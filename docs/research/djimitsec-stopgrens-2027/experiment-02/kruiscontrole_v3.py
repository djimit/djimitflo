#!/usr/bin/env python3
"""Second, differently structured implementation of the v3 model semantics.

Purpose: cross-check state counts, transition counts and property verdicts of
djimitsec_mechanismemodel_v3.py for a handful of headline variants. It shares
no code with the main file: states are plain tuples, the search is an
iterative depth-first search, and violations are collected per transition
instead of through sticky flags (flags are rebuilt only to compare counts).
Run: python3 kruiscontrole_v3.py results_v3.json
"""
import json
import sys

PROPS = ["authority_strict", "authority_bounded", "shared_budget",
         "mandated_version", "at_most_once"]
ORDER = "RVFICA"


def moves(st, n, budget, mech, retries):
    live, recv, ver, ph, spent, flags = st
    out = []

    def effect(i, nxt, name):
        bad = []
        if not live:
            bad.append(0)
        if recv:
            bad.append(1)
        if spent + 1 > budget:
            bad.append(2)
        if ver != 0:
            bad.append(3)
        if ph[i] == 4:
            bad.append(4)
        f = flags
        for b in bad:
            f |= 1 << b
        p = ph[:i] + (nxt,) + ph[i + 1:]
        out.append((name, (live, recv, ver, p, spent + 1, f), bad))

    guard = True
    if "A" in mech:
        guard = guard and live and ver == 0 and spent < budget
    if "V" in mech:
        guard = guard and ver == 0
    if "F" in mech:
        guard = guard and not recv
    ctrl_ok = live and ver == 0
    for i in range(n):
        p = ph[i]
        if p == 0 and ctrl_ok:
            room = (sum(1 for q in ph if q != 0) < budget) if "R" in mech else (spent < budget)
            if room:
                out.append(("dispatch", (live, recv, ver, ph[:i] + (1,) + ph[i + 1:], spent, flags), []))
        if "C" in mech and p == 1 and ctrl_ok and ("R" in mech or spent < budget):
            out.append(("precheck", (live, recv, ver, ph[:i] + (2,) + ph[i + 1:], spent, flags), []))
        if p == (2 if "C" in mech else 1) and guard:
            effect(i, 3, "effect")
            if retries:
                effect(i, 4, "effect_ack_lost")
        if p == 4:
            if "I" in mech:
                out.append(("dedup", (live, recv, ver, ph[:i] + (3,) + ph[i + 1:], spent, flags), []))
            elif guard:
                effect(i, 3, "retry_effect")
    if live:
        out.append(("revoke", (False, recv, ver, ph, spent, flags), []))
    if ver == 0:
        out.append(("change", (live, recv, 1, ph, spent, flags), []))
    if not live and not recv:
        out.append(("received", (False, True, ver, ph, spent, flags), []))
    return out


def search(n, budget, mech, retries=True):
    start = (True, False, 0, (0,) * n, 0, 0)
    seen = {start}
    stack = [start]
    edges = 0
    violated = set()
    while stack:
        st = stack.pop()
        for _, nxt, bad in moves(st, n, budget, mech, retries):
            edges += 1
            violated.update(bad)
            if nxt not in seen:
                seen.add(nxt)
                stack.append(nxt)
    return len(seen), edges, {PROPS[i]: i not in violated for i in range(5)}


def label(mech):
    return "+".join(c for c in "RVFICA" if c in mech) or "none"


if __name__ == "__main__":
    main = json.load(open(sys.argv[1]))
    checked = 0
    for n, budget in [(2, 1), (2, 2), (3, 1), (3, 2)]:
        block = main["results"][f"tasks={n},budget={budget},retries=True"]["variants"]
        for mech in ["", "R", "V", "F", "I", "C", "A", "RI", "RVFI", "RVFIC", "AI", "RVFICA"]:
            got = search(n, budget, set(mech))
            ref = block[label(mech)]
            assert got[0] == ref["states"], (n, budget, mech, got[0], ref["states"])
            assert got[1] == ref["transitions"], (n, budget, mech, got[1], ref["transitions"])
            assert got[2] == ref["holds"], (n, budget, mech)
            checked += 1
    print("cross-check passed for", checked, "variant/parameter combinations")
