"""Count recorded inputs for offline investigation of panel-cohort check timeouts.

Usage: python3 scripts/verification-replay-inputs.py DB --as-of 2026-12-11T13:42:33Z
Uses a read-only SQLite snapshot. No Git operations, worktree paths, patch exports
or command execution. A matching patch hash authenticates only the stored text.
"""
import argparse
from datetime import datetime
import hashlib
import json
from pathlib import Path
import re
import sqlite3


COHORT = """
SELECT w.metadata
FROM specialist_panels p
JOIN self_improvements s ON s.panel_id = p.id
JOIN goals g ON g.improvement_id = s.id
JOIN loop_runs r ON r.goal_id = g.id
JOIN worker_leases w ON w.loop_run_id = r.id
JOIN tasks t ON t.id = json_extract(w.metadata, '$.execution_task_id')
WHERE julianday(p.created_at) BETWEEN julianday(:at, '-7 days') AND julianday(:at)
  AND s.status = 'infra_failed' AND w.role = 'maker' AND t.status = 'completed'
  AND EXISTS (SELECT 1 FROM json_each(w.metadata, '$.deterministic_checks') c
              WHERE json_extract(c.value, '$.name') = 'test:changed'
                AND json_extract(c.value, '$.timed_out') = 1)
"""


def summarize(rows):
    counts = dict(leases=0, recorded_base=0, matching_patch_hash=0,
                  intact_capture_fields=0, declared_check_list=0,
                  recorded_worktree_head=0, complete_input_records=0)
    keys = set()
    for (metadata,) in rows:
        meta = json.loads(metadata)
        counts['leases'] += 1
        read_set = meta.get('evidence_read_set')
        base = read_set.get('base') if isinstance(read_set, dict) else None
        has_base = isinstance(base, str) and bool(re.fullmatch('[a-f0-9]{40}', base))
        head = meta.get('worktree_head')
        counts['recorded_worktree_head'] += isinstance(head, str) and bool(re.fullmatch('[a-f0-9]{40}', head))
        checks = meta.get('required_deterministic_checks')
        declared = (isinstance(checks, list) and bool(checks)
                    and all(isinstance(item, str) and item.strip() for item in checks)
                    and len(checks) == len(set(checks)) and 'test:changed' in checks)
        patch = meta.get('diff')
        digest = meta.get('diff_sha256')
        matches = (isinstance(patch, str) and bool(patch)
                   and hashlib.sha256(patch.encode()).hexdigest() == digest)
        intact = (matches and meta.get('diff_truncated') is False
                  and type(meta.get('diff_redacted')) is int and meta['diff_redacted'] == 0)
        counts['recorded_base'] += has_base
        counts['matching_patch_hash'] += matches
        counts['intact_capture_fields'] += intact
        counts['declared_check_list'] += declared
        if has_base and intact and declared:
            counts['complete_input_records'] += 1
            keys.add((base, digest, tuple(checks)))
    return {**counts, 'distinct_recorded_input_tuples': len(keys),
            'exact_tree_replay_verified': None}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('database', type=Path)
    parser.add_argument('--as-of', required=True, help='UTC end of panel creation window')
    args = parser.parse_args()
    at = datetime.fromisoformat(args.as_of.replace('Z', '+00:00'))
    if at.utcoffset() is None or at.utcoffset().total_seconds() != 0:
        parser.error('--as-of must specify UTC')
    db = sqlite3.connect(args.database.resolve().as_uri() + '?mode=ro', uri=True)
    try:
        db.execute('PRAGMA query_only=ON')
        data = summarize(db.execute(COHORT, {'at': at.isoformat()}))
    finally:
        db.close()
    print(json.dumps({'panel_window_end': at.isoformat(), **data}, indent=2))


if __name__ == '__main__':
    main()
