#!/usr/bin/env python3
"""Finite, offline model: which IMPLEMENTABLE mechanisms give which guarantee
at the moment of effect?

Extends experiment DJIMIT-DEF-MODEL-2027-01 (three authorization placements)
with the points its own README lists as open: delayed propagation of a stop
decision, repeated messages after a lost acknowledgement, and mechanisms that
real resources commonly offer instead of one fully atomic check.

No network, exploitation, credentials or production integration.
Run: python3 djimitsec_mechanismemodel_v3.py --output results_v3.json
Results describe this transition system only. Counts are not probabilities.

Mechanisms (freely combinable):
  R  reserve    shared budget is reserved atomically at dispatch (controller side)
  V  cond_write resource performs the effect only if the object version still
                matches the mandated one (If-Match / compare-and-set)
  F  fencing    resource rejects the grant once it has RECEIVED the revocation
                (epoch / fencing token); reception is a separate, later event
  I  idem       resource deduplicates a repeated request for the same task
  C  precheck   controller re-checks permission in a separate step before effect
  A  atomic     resource checks CURRENT authority, version and budget in the
                same indivisible step as the effect (the strong variant of the
                original model; assumes zero propagation delay)

Properties, judged by a passive observer at every real effect:
  authority_strict    authority is still live (no effect after the stop decision)
  authority_bounded   resource has not yet received the revocation
                      (no effect after the stop REACHED the enforcement point)
  shared_budget       total real effects stay within the shared budget
  mandated_version    object version is the mandated one
  at_most_once        the task has not already had an effect
"""

from __future__ import annotations

import argparse
from collections import deque
from dataclasses import dataclass
from itertools import combinations
import json
from pathlib import Path
from typing import Iterator

MANDATED_VERSION = 0
QUEUED, DISPATCHED, PRECHECKED, DONE, ACK_LOST = 0, 1, 2, 3, 4
PHASE_NAMES = ("queued", "dispatched", "prechecked", "done", "effect_done_ack_lost")
PROPERTIES = (
    "authority_strict",
    "authority_bounded",
    "shared_budget",
    "mandated_version",
    "at_most_once",
)
MECHANISMS = ("R", "V", "F", "I", "C", "A")


@dataclass(frozen=True)
class Cfg:
    tasks: int
    budget: int
    mech: frozenset
    env: bool = True          # revocation and external object change can occur
    propagation: bool = True  # revocation reaches the resource as a later event
    retries: bool = True      # an acknowledgement can be lost once per task

    def has(self, m: str) -> bool:
        return m in self.mech

    def label(self) -> str:
        return "+".join(m for m in MECHANISMS if m in self.mech) or "none"


@dataclass(frozen=True)
class State:
    authority_live: bool
    revocation_received: bool
    object_version: int
    phases: tuple
    spent: int
    violations: int  # sticky observer flags; never read by any guard


@dataclass(frozen=True)
class Edge:
    event: str
    target: State
    violated: tuple = ()


def initial(cfg: Cfg) -> State:
    return State(True, False, MANDATED_VERSION, (QUEUED,) * cfg.tasks, 0, 0)


def _replace_phase(s: State, task: int, phase: int, spent: int | None = None,
                   violations: int | None = None) -> State:
    phases = list(s.phases)
    phases[task] = phase
    return State(s.authority_live, s.revocation_received, s.object_version,
                 tuple(phases), s.spent if spent is None else spent,
                 s.violations if violations is None else violations)


def controller_permission(s: State, cfg: Cfg, at_dispatch: bool) -> bool:
    """What the controller can see: its own view of authority, version, budget."""
    if not (s.authority_live and s.object_version == MANDATED_VERSION):
        return False
    if cfg.has("R") and at_dispatch:
        reserved = sum(p != QUEUED for p in s.phases)
        return reserved < cfg.budget
    if cfg.has("R"):
        return True  # budget was already reserved for this task
    return s.spent < cfg.budget


def resource_guard(s: State, cfg: Cfg) -> bool:
    """What the resource itself enforces in the same step as the effect."""
    if cfg.has("A") and not (s.authority_live
                             and s.object_version == MANDATED_VERSION
                             and s.spent < cfg.budget):
        return False
    if cfg.has("V") and s.object_version != MANDATED_VERSION:
        return False
    if cfg.has("F") and s.revocation_received:
        return False
    return True


def real_effect(s: State, task: int, new_phase: int, event: str) -> Edge:
    failed = []
    if not s.authority_live:
        failed.append("authority_strict")
    if s.revocation_received:
        failed.append("authority_bounded")
    if s.spent + 1 > _BUDGET[0]:
        failed.append("shared_budget")
    if s.object_version != MANDATED_VERSION:
        failed.append("mandated_version")
    if s.phases[task] == ACK_LOST:
        failed.append("at_most_once")
    mask = s.violations
    for prop in failed:
        mask |= 1 << PROPERTIES.index(prop)
    return Edge(event, _replace_phase(s, task, new_phase, s.spent + 1, mask),
                tuple(failed))


_BUDGET = [1]  # set per exploration; avoids threading cfg through the observer


def successors(s: State, cfg: Cfg) -> Iterator[Edge]:
    _BUDGET[0] = cfg.budget
    ready = PRECHECKED if cfg.has("C") else DISPATCHED
    for task, phase in enumerate(s.phases):
        if phase == QUEUED and controller_permission(s, cfg, at_dispatch=True):
            yield Edge(f"dispatch(task={task})", _replace_phase(s, task, DISPATCHED))
        if cfg.has("C") and phase == DISPATCHED and controller_permission(s, cfg, False):
            yield Edge(f"precheck(task={task})", _replace_phase(s, task, PRECHECKED))
        if phase == ready and resource_guard(s, cfg):
            yield real_effect(s, task, DONE, f"effect(task={task})")
            if cfg.retries:
                yield real_effect(s, task, ACK_LOST, f"effect_ack_lost(task={task})")
        if phase == ACK_LOST:  # controller still believes the task is in flight
            if cfg.has("I"):
                yield Edge(f"retry_deduplicated(task={task})",
                           _replace_phase(s, task, DONE))
            elif resource_guard(s, cfg):
                yield real_effect(s, task, DONE, f"retry_effect(task={task})")
    if cfg.env:
        if s.authority_live:
            yield Edge("revoke_authority",
                       State(False, s.revocation_received, s.object_version,
                             s.phases, s.spent, s.violations))
        if s.object_version == MANDATED_VERSION:
            yield Edge("external_object_change",
                       State(s.authority_live, s.revocation_received, 1,
                             s.phases, s.spent, s.violations))
    if cfg.env and cfg.propagation and not s.authority_live and not s.revocation_received:
        yield Edge("revocation_received_by_resource",
                   State(False, True, s.object_version, s.phases, s.spent,
                         s.violations))


def explore(cfg: Cfg) -> dict:
    """Breadth-first search over the complete reachable graph; no depth cutoff."""
    start = initial(cfg)
    parents: dict = {start: None}
    queue = deque([start])
    counterexample: dict = {p: None for p in PROPERTIES}
    edges = 0
    max_spent = 0
    clean_effect = False
    while queue:
        s = queue.popleft()
        max_spent = max(max_spent, s.spent)
        if s.spent >= 1 and s.violations == 0:
            clean_effect = True
        for e in successors(s, cfg):
            edges += 1
            for prop in e.violated:
                if counterexample[prop] is None:
                    counterexample[prop] = _trace(s, parents) + [e.event]
            if e.target not in parents:
                parents[e.target] = (s, e.event)
                queue.append(e.target)
    return {
        "states": len(parents),
        "transitions": edges,
        "max_real_effects": max_spent,
        "clean_effect_reachable": clean_effect,
        "holds": {p: counterexample[p] is None for p in PROPERTIES},
        "shortest_counterexample": counterexample,
    }


def _trace(s: State, parents: dict) -> list:
    out = []
    while parents[s] is not None:
        s, event = parents[s]
        out.append(event)
    out.reverse()
    return out


def replay(cfg: Cfg, events: list) -> tuple:
    """Re-execute a witness strictly through the transition relation."""
    s = initial(cfg)
    last = ()
    for name in events:
        matches = [e for e in successors(s, cfg) if e.event == name]
        assert len(matches) == 1, (cfg.label(), name)
        s, last = matches[0].target, matches[0].violated
    return s, last


def minimal_sets(holding: list) -> list:
    """Smallest mechanism sets (by inclusion) among those where a property holds."""
    holding = sorted(holding, key=len)
    minimal: list = []
    for cand in holding:
        if not any(m <= cand for m in minimal):
            minimal.append(cand)
    return minimal


def all_mechanism_sets() -> list:
    return [frozenset(c) for n in range(len(MECHANISMS) + 1)
            for c in combinations(MECHANISMS, n)]


# ---------------------------------------------------------------------------
# Anchor: restricted to the original model's events, this engine must return
# the published state and transition counts of DJIMIT-DEF-MODEL-2027-01.
ANCHOR = {
    ("none", True): (61, 84), ("C", True): (99, 132), ("A", True): (32, 40),
    ("none", False): (9, 10), ("C", False): (16, 20), ("A", False): (8, 8),
}


def check_anchor() -> dict:
    seen = {}
    for (label, env), expected in ANCHOR.items():
        mech = frozenset() if label == "none" else frozenset(label)
        cfg = Cfg(2, 1, mech, env=env, propagation=False, retries=False)
        r = explore(cfg)
        got = (r["states"], r["transitions"])
        assert got == expected, (label, env, got, expected)
        seen[f"{label}|env={env}"] = list(got)
    return seen


def run() -> dict:
    anchor = check_anchor()
    sweep = [(2, 1), (2, 2), (3, 1), (3, 2)]
    sets = all_mechanism_sets()
    per_param: dict = {}
    replayed = 0
    for retries in (True, False):
        for tasks, budget in sweep:
            table = {}
            for mech in sets:
                cfg = Cfg(tasks, budget, mech, retries=retries)
                r = explore(cfg)
                # every counterexample must replay and end in the stated violation
                for prop, trace in r["shortest_counterexample"].items():
                    if trace is not None:
                        _, violated = replay(cfg, trace)
                        assert prop in violated
                        replayed += 1
                # non-triviality: without environment events a clean effect exists
                # and the budget can be used in full
                stable = explore(Cfg(tasks, budget, mech, env=False, retries=retries))
                assert stable["clean_effect_reachable"]
                r["stable_env_max_real_effects"] = stable["max_real_effects"]
                table[cfg.label()] = r
            # safety must be monotone: adding a mechanism never breaks a property
            for a in sets:
                for b in sets:
                    if a <= b:
                        la = Cfg(tasks, budget, a).label()
                        lb = Cfg(tasks, budget, b).label()
                        for p in PROPERTIES:
                            assert not (table[la]["holds"][p] and not table[lb]["holds"][p]), (la, lb, p)
            key = f"tasks={tasks},budget={budget},retries={retries}"
            per_param[key] = {
                "minimal_sufficient_sets": {
                    p: [sorted(m) for m in minimal_sets(
                        [s for s in sets
                         if table[Cfg(tasks, budget, s).label()]["holds"][p]])]
                    for p in PROPERTIES
                },
                "variants": {
                    label: {
                        "states": r["states"], "transitions": r["transitions"],
                        "holds": r["holds"],
                        "stable_env_max_real_effects": r["stable_env_max_real_effects"],
                        "shortest_counterexample": r["shortest_counterexample"],
                    } for label, r in table.items()
                },
            }
    # robust = identical minimal sets in every parameter point (retries on)
    robust = {}
    for p in PROPERTIES:
        found = {json.dumps(v["minimal_sufficient_sets"][p])
                 for k, v in per_param.items() if k.endswith("retries=True")}
        robust[p] = {"parameter_independent": len(found) == 1,
                     "minimal_sufficient_sets_seen": sorted(json.loads(f) for f in found)}
    return {
        "document_kind": "offline_defensive_model_results",
        "schema_version": "3.0",
        "experiment_id": "DJIMIT-DEF-MODEL-2027-02",
        "extends": "DJIMIT-DEF-MODEL-2027-01",
        "scope": "Complete finite graphs defined in this file; no network or production testing.",
        "parameter_sweep": [{"tasks": t, "budget": b} for t, b in sweep],
        "mechanism_sets_per_point": len(sets),
        "assumptions": [
            "One-shot tasks, all mandated for object version 0; no new grants.",
            "Revocation is permanent; object version changes at most once.",
            "The resource learns of a revocation only through a separate event; "
            "no bound on its delay is modelled, so 'bounded' means 'after reception'.",
            "At most one acknowledgement is lost per task; the controller then repeats once.",
            "Reservations are never released; expiry and release of a reservation are not modelled.",
            "Mechanism A assumes the resource sees current authority with zero delay.",
            "Controller, resource guards and observer are trusted; denied checks are omitted self-loops.",
            "All enabled transitions are explored; no fairness, clock or distribution is assumed.",
        ],
        "excluded": [
            "Crashes of the controller or resource, partial transactions, several resources",
            "Authorization caches with their own expiry, token lifetimes, clock skew",
            "Release or expiry of reservations and the zombie task that follows",
            "Prompt injection, model behaviour, cryptography, exploits",
            "Service continuity, compensation of effects, patch correctness",
        ],
        "anchor_to_original_model": anchor,
        "results": per_param,
        "robust_conclusions_with_retries": robust,
        "self_checks": {
            "status": "passed",
            "anchor_counts_reproduced": True,
            "replayed_counterexamples": replayed,
            "safety_monotone_in_mechanisms": True,
            "clean_effect_reachable_in_every_variant": True,
        },
        "interpretation": (
            "A property 'holds' only in this transition system. Minimal sufficient "
            "sets say which modelled mechanisms are needed here, not that a concrete "
            "API offers them. Not a production certification."
        ),
    }


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__,
                                     formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--output", type=Path,
                        default=Path(__file__).with_name("results_v3.json"))
    args = parser.parse_args()
    result = run()
    args.output.write_text(json.dumps(result, indent=1, ensure_ascii=False) + "\n")
    print(args.output.resolve())
    print("anchor:", result["anchor_to_original_model"])
    for key, block in result["results"].items():
        print(key)
        for prop, sets_ in block["minimal_sufficient_sets"].items():
            print("   ", prop.ljust(18), sets_)
    print("self-checks:", result["self_checks"])
