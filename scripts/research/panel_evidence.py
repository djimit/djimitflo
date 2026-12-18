"""Offline diagnostic for stored specialist citations. Print aggregate counts only."""
import json
import re
import sqlite3
import sys
from collections import Counter, defaultdict
from contextlib import closing
from pathlib import Path


def pages(reason):
    # kb-corpus joins path@score pairs with spaces. Ambiguous legacy rows
    # (including paths with spaces) must not be resolved by substring matching.
    tokens = (reason or "").split()
    matches = [re.fullmatch(r"(.+)@(?:0\.\d{2}|1\.00)", token) for token in tokens]
    if not matches or not all(matches):
        return None
    return {match[1] for match in matches}


def report(db):
    retrievals = defaultdict(list)
    unreadable = 0
    for panel, reason, stamp in db.execute("""
        SELECT subject_id, reason, julianday(created_at) FROM judgments
        WHERE judgment='kb_retrieval' AND subject_type='specialist_panel'
          AND decision='yes' AND julianday(created_at) <= julianday('now')
    """):
        paths = pages(reason)
        if paths is None:
            unreadable += 1
        else:
            retrievals[panel].append((stamp, paths))

    cited = set()
    exact = set()
    linked = {}
    malformed = 0
    for panel, raw, stamp in db.execute("""
        SELECT panel_id, evidence_refs_json, julianday(updated_at)
        FROM specialist_reviews WHERE status='submitted'
        AND julianday(updated_at) <= julianday('now')
    """):
        try:
            refs = json.loads(raw or "null")
        except (ValueError, RecursionError):
            refs = None
        if not isinstance(refs, list) or not all(isinstance(ref, str) for ref in refs):
            malformed += 1
            continue
        paths = {ref[3:] for ref in refs if ref.startswith("kb:") and len(ref) > 3}
        if not paths:
            continue
        cited.add(panel)
        prior = {hit for at, hits in retrievals.get(panel, []) if at < stamp for hit in hits}
        if prior & paths:
            exact.add(panel)
        elif not any(path.startswith((hit + ": ", hit + " ")) for hit in prior
                     if hit.endswith(".md") for path in paths):
            continue
        linked[panel] = min(stamp, linked.get(panel, stamp))

    memory_panels = set()
    promoted = set()
    rejected = set()
    for panel, status, kind in db.execute("""
        SELECT p.id, m.status, m.memory_type FROM specialist_panels p
        JOIN memory_candidates m ON m.id=json_extract(p.metadata, '$.memory_candidate_id')
        WHERE json_extract(m.metadata, '$.review_panel_id')=p.id
    """):
        if panel in cited:
            memory_panels.add(panel)
            if status == "promoted" and kind == "operational_memory":
                promoted.add(panel)
            if status == "rejected":
                rejected.add(panel)

    proposals = set()
    with_run = set()
    completed = set()
    verified = set()
    run_states = Counter()
    for panel, proposal, status, run_at, run_status, executed in db.execute("""
        SELECT s.panel_id, s.id, s.status, julianday(r.created_at), r.status,
               EXISTS (SELECT 1 FROM worker_leases w WHERE w.loop_run_id=r.id
                       AND w.role='maker' AND w.status='completed' AND w.runtime <> 'manual'
                       AND julianday(w.updated_at) BETWEEN julianday(r.created_at) AND julianday('now'))
        FROM self_improvements s
        LEFT JOIN goals g ON g.improvement_id=s.id
        LEFT JOIN loop_runs r ON r.goal_id=g.id AND julianday(r.created_at)<=julianday('now')
        WHERE s.panel_id IS NOT NULL
    """):
        if panel not in linked:
            continue
        proposals.add(proposal)
        if run_at is None or run_at <= linked[panel]:
            continue
        with_run.add(proposal)
        state = run_status if run_status in ("blocked", "cancelled", "completed", "failed", "running") else "other"
        run_states[state] += 1
        if executed:
            completed.add(proposal)
            if status == "verified":
                verified.add(proposal)
    return dict(citing_memory_panels=len(memory_panels),
                promoted_operational_memory_panels=len(promoted),
                rejected_memory_panels=len(rejected),
                promoted_with_exact_prior_match=len(promoted & exact),
                promoted_including_annotated=len(promoted.intersection(linked)),
                later_run_states=dict(run_states), panels_with_parseable_retrieval=len(retrievals), unreadable_retrievals=unreadable,
                malformed_reviews=malformed, panels_citing_kb=len(cited),
                exact_match_panels=len(exact), including_annotated_panels=len(linked), linked_proposals=len(proposals),
                proposals_with_later_run=len(with_run), with_completed_nonmanual_maker=len(completed),
                matching_proposals_currently_verified=len(verified), causal_gain=None)


if __name__ == "__main__":
    if len(sys.argv) != 2:
        raise SystemExit("Supply an authorized local SQLite ledger path")
    uri = Path(sys.argv[1]).resolve(strict=True).as_uri() + "?mode=ro"
    with closing(sqlite3.connect(uri, uri=True)) as ledger:
        ledger.execute("PRAGMA query_only=ON")
        ledger.execute("BEGIN")
        print(json.dumps(report(ledger), indent=2))
