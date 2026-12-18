"""Read-only, same-host temporal replay. No retrieved content leaves the process."""
import argparse
import hashlib
import json
import re
import sqlite3
from collections import Counter
from contextlib import closing
from pathlib import Path


SQL = """
SELECT m.id, m.content, s.source, s.title, s.description, s.fingerprint,
       julianday(s.created_at) AS asked, julianday(l.created_at) AS started,
       julianday(json_extract(m.metadata,'$.promoted_at')) AS promoted,
       julianday(m.updated_at) AS modified,
       json_extract(l.findings_json,'$[0].file') AS file
FROM memory_candidates m
JOIN specialist_panels p ON p.id=json_extract(m.metadata,'$.review_panel_id')
  AND json_extract(p.metadata,'$.memory_candidate_id')=m.id
JOIN loop_runs l ON l.id=json_extract(m.metadata,'$.loop_run_id')
  AND m.source_ref=('loop:' || l.id)
JOIN goals g ON g.id=l.goal_id
JOIN self_improvements s ON s.id=g.improvement_id
WHERE l.repository_path=? AND l.organization_id=? AND l.loop_name='doc-drift-and-small-fix-loop'
  AND l.status='completed' AND coalesce(json_extract(l.metadata,'$.synthetic'),0)=0
  AND json_array_length(l.findings_json)=1
  AND m.status='promoted' AND m.promotion_status='promoted'
  AND m.memory_type='operational_memory' AND m.store='episodic' AND m.sensitivity='normal'
  AND json_extract(m.metadata,'$.trust_level')='validated'
  AND json_extract(m.metadata,'$.candidate_only')=0
  AND EXISTS (SELECT 1 FROM specialist_reviews r, json_each(r.evidence_refs_json) e
              WHERE r.panel_id=p.id AND r.status='submitted' AND e.type='text' AND e.value GLOB 'kb:?*')
ORDER BY asked,m.id LIMIT 1001
"""


def fingerprint(source, title, description):
    raw = "\0".join((source, title.strip().lower(), description.strip().lower()))
    return hashlib.sha256(raw.encode()).hexdigest()


def eligible(row, now):
    if any(not isinstance(row[key], str) or not row[key].strip()
           for key in ('file', 'content', 'source', 'title', 'description', 'fingerprint')):
        return 'missing_fields'
    # LoopService uses this sentinel when an objective has no individual artifact.
    if row['file'].strip() == '(repository-wide objective; no single target file)':
        return 'no_target_file'
    if any(row[key] is None for key in ('asked', 'started', 'promoted', 'modified')):
        return 'missing_clock'
    if not row['asked'] <= row['started'] <= row['promoted'] <= row['modified'] <= now:
        return 'invalid_order'
    if fingerprint(row['source'], row['title'], row['description']) != row['fingerprint']:
        return 'changed_input'
    return None


def prior(rows, query):
    seen = {query['fingerprint']}
    for row in rows:
        if row['modified'] >= query['asked'] or row['fingerprint'] in seen:
            continue
        seen.add(row['fingerprint'])
        yield row


def rank(index, candidates, title):
    # Rebuild per query so future documents cannot influence term statistics.
    index.execute('DELETE FROM docs')
    index.executemany('INSERT INTO docs(rowid,body) VALUES (?,?)',
                      ((i, row['content'][:4000]) for i, row in enumerate(candidates, 1)))
    terms = list(dict.fromkeys(re.findall(r'[^\W_]+', title[:1000].lower())))[:32]
    if not terms:
        return []
    query = ' OR '.join(f'"{term}"' for term in terms)
    hits = index.execute('SELECT rowid FROM docs WHERE docs MATCH ? ORDER BY rank,rowid LIMIT 5', (query,))
    return [candidates[i - 1] for (i,) in hits]


def evaluate(rows, now):
    if len(rows) > 1000:
        raise ValueError('Replay limit exceeded')
    excluded = Counter()
    valid = []
    for row in rows:
        reason = eligible(row, now)
        if reason:
            excluded[reason] += 1
        else:
            valid.append(row)
    recent = sorted(valid, key=lambda row: (-row['promoted'], row['id']))
    seen = set()
    outcomes = Counter()
    with_hits = 0
    with_pool = 0
    with closing(sqlite3.connect(':memory:')) as index:
        index.execute('PRAGMA temp_store=MEMORY')
        index.execute('CREATE VIRTUAL TABLE docs USING fts5(body)')
        for query in sorted(valid, key=lambda row: (row['asked'], row['id'])):
            if query['fingerprint'] in seen:
                continue
            seen.add(query['fingerprint'])
            pool = list(prior(recent, query))
            with_pool += bool(pool)
            hits = rank(index, pool, query['title'])
            with_hits += bool(hits)
            def same_file(items):
                return any(item['file'] == query['file'] for item in items)
            if same_file(pool):
                outcomes[same_file(hits), same_file(pool[:5])] += 1
    n = sum(outcomes.values())
    both = outcomes[True, True]
    return dict(scoped_rows=len(rows), excluded=dict(excluded), eligible_memories=len(valid),
                queries=len(seen), duplicate_queries=len(valid)-len(seen), with_prior_pool=with_pool,
                with_lexical_hits=with_hits, no_prior_same_file=len(seen)-n, comparable=n,
                lexical_at_5=both + outcomes[True, False] if n else None,
                recency_at_5=both + outcomes[False, True] if n else None,
                lexical_only=outcomes[True, False], recency_only=outcomes[False, True],
                both=both, neither=outcomes[False, False], verified_gain=None,
                verdict='INSUFFICIENT' if n < 30 else 'DESCRIPTIVE_ONLY')


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('ledger', type=Path)
    parser.add_argument('--repository', required=True)
    parser.add_argument('--organization', required=True)
    args = parser.parse_args()
    if not args.repository.strip() or not args.organization.strip():
        parser.error('Repository and organization must be nonempty')
    uri = args.ledger.resolve(strict=True).as_uri() + '?mode=ro'
    with closing(sqlite3.connect(uri, uri=True)) as db:
        db.row_factory = sqlite3.Row
        db.execute('PRAGMA query_only=ON')
        db.execute('PRAGMA temp_store=MEMORY')
        db.execute('BEGIN')
        now = db.execute("SELECT julianday('now')").fetchone()[0]
        rows = db.execute(SQL, (args.repository, args.organization)).fetchall()
        print(json.dumps(evaluate(rows, now), indent=2))
