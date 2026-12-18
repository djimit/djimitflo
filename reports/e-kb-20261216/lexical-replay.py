"""Read-only, same-host lexical replay. Only aggregates leave the process."""
import hashlib
import json
import re
import sqlite3
import statistics
import sys
import time
from pathlib import Path


def sha(value):
    return hashlib.sha256(value.encode("utf-8")).hexdigest()


def js_prefix(value, limit):
    return value.encode("utf-16-le")[:limit * 2].decode("utf-16-le", errors="replace")


def citations(node):
    if isinstance(node, dict):
        for value in node.values():
            yield from citations(value)
    elif isinstance(node, list):
        for value in node:
            yield from citations(value)
    elif isinstance(node, str):
        yield from re.findall(r'\bkb:([\w./ -]+?\.md)\b', node)


def replay(source_path, chunking, historical=False):
    source = sqlite3.connect(Path(source_path).resolve().as_uri() + "?mode=ro", uri=True)
    source.row_factory = sqlite3.Row
    source.execute("pragma query_only=ON")
    source.execute("begin")
    index = sqlite3.connect(":memory:")
    index.execute("create virtual table docs using fts5(path, title, excerpt)")
    votes = {(r[0], r[1]): r[2] for r in source.execute("""
        select subject_id,state_hash,decision from judgments where judgment='content_safety'
        and subject_type='kb_page' and decision in ('yes','no') order by created_at,rowid""")}
    manifest = hashlib.sha256()
    cohort = hashlib.sha256()
    allowed = set()
    for path, title, body, digest in source.execute("select path,title,body,sha from kb_pages where quarantined_at is null order by path"):
        combined = title + "\n" + body
        checked = combined if chunking else js_prefix(combined, 4000)
        if not checked.startswith(title + "\n"):
            continue
        if sha(body) != digest or votes.get((path, sha(checked)[:16])) != "yes":
            continue
        excerpt = js_prefix(" ".join(body.split()), 600)
        # Requiring excerpt to fall inside the checked window also covers leading whitespace.
        checked_body = checked[len(title) + 1:]
        if not " ".join(checked_body.split()).startswith(excerpt):
            continue
        index.execute("insert into docs values(?,?,?)", (path, title, excerpt))
        allowed.add(path)
        manifest.update(json.dumps([path, title, digest]).encode() + b"\n")
    index.execute("create virtual table vocab using fts5vocab(docs,'row')")
    frequencies = dict(index.execute("select term,doc from vocab"))
    cutoff = "2026-11-23" if historical else None
    panels = list(source.execute("""select id,topic,context_json from specialist_panels p
        where (:cutoff is null or julianday(p.created_at) < julianday(:cutoff))
          and exists (select 1 from specialist_reviews r where r.panel_id=p.id
            and (:cutoff is null or julianday(r.created_at) < julianday(:cutoff)))
        order by julianday(p.created_at) desc,p.id limit :cap""",
        {"cutoff": cutoff, "cap": 200 if historical else 50}))
    elapsed = []
    nonempty = cited_queries = matched_queries = absent_refs = 0
    for panel in panels:
        inputs = panel["topic"] + "\n" + js_prefix(panel["context_json"] or "{}", 2000)
        words = set(re.findall(r"[^\W\d_]{3,}", inputs.casefold()))
        terms = sorted((w for w in words if w in frequencies and frequencies[w] < len(allowed)/2),
                       key=lambda w: (frequencies[w], w))[:12]
        start = time.monotonic()
        hits = set()
        if terms:
            query = " OR ".join('"' + term + '"' for term in terms)
            hits = {r[0] for r in index.execute("select path from docs where docs match ? order by bm25(docs,2,4,1),path limit 5", (query,))}
        elapsed.append((time.monotonic()-start)*1000)
        nonempty += bool(hits)
        refs = set()
        for (raw,) in source.execute("""select evidence_refs_json from specialist_reviews where panel_id=?
                and (? is null or julianday(created_at) < julianday(?))""", (panel["id"], cutoff, cutoff)):
            refs.update(citations(json.loads(raw or "[]")))
        cohort.update(json.dumps([panel["id"], inputs, sorted(refs)]).encode() + b"\n")
        absent_refs += len(refs - allowed)
        if refs & allowed:
            cited_queries += 1
            matched_queries += bool(hits & refs)
    source.rollback()
    source.close()
    index.close()
    return dict(corpus_sha256=manifest.hexdigest(), panel_inputs_and_citations_sha256=cohort.hexdigest(),
                cohort_before_utc=cutoff, safety_chunking=chunking, pages=len(allowed), panel_queries=len(panels), queries_with_candidates=nonempty,
                queries_with_eligible_logged_citations=cited_queries, matched_cited_queries_at_5=matched_queries if cited_queries else None,
                out_of_snapshot_citations=absent_refs, search_median_ms=round(statistics.median(elapsed),2) if elapsed else None,
                verified_task_success=None, human_recall_at_5=None)


if __name__ == "__main__":
    if len(sys.argv) not in (3, 4) or sys.argv[2] not in {"on", "off"} or sys.argv[3:] not in ([], ["--historical"]):
        raise SystemExit("Supply read-only ledger path, safety chunking mode (on/off) and optionally --historical")
    print(json.dumps(replay(sys.argv[1], sys.argv[2] == "on", bool(sys.argv[3:])), indent=2))
