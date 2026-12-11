import hashlib
import json
from pathlib import Path
import runpy
import sqlite3
import unittest

probe = runpy.run_path(str(Path(__file__).with_name('verification-replay-inputs.py')))
summarize = probe['summarize']


class ReplayInputEvidenceTest(unittest.TestCase):
    def test_digest_and_capture_provenance(self):
        meta = dict(diff='original', diff_sha256=hashlib.sha256(b'original').hexdigest(),
                    diff_truncated=False, diff_redacted=0,
                    required_deterministic_checks=['test:changed'], evidence_read_set={'base': 'a' * 40})
        rows = [meta, meta, {**meta, 'diff': 'changed'}, {**meta, 'diff_redacted': False},
                {**meta, 'diff_truncated': True}, {**meta, 'required_deterministic_checks': []},
                {**meta, 'required_deterministic_checks': ['test:changed'] * 2},
                {**meta, 'evidence_read_set': None}, {}]
        result = summarize((json.dumps(row),) for row in rows)
        self.assertEqual(result['leases'], 9)
        self.assertEqual(result['complete_input_records'], 2)
        self.assertEqual(result['distinct_recorded_input_tuples'], 1)
        self.assertEqual(result['recorded_worktree_head'], 0)
        self.assertIsNone(result['exact_tree_replay_verified'])

    def test_only_completed_task_with_timed_out_changed_check_counts_once(self):
        db = sqlite3.connect(':memory:')
        self.addCleanup(db.close)
        db.executescript('''
            CREATE TABLE specialist_panels (id, created_at);
            CREATE TABLE self_improvements (id, panel_id, status);
            CREATE TABLE goals (id, improvement_id);
            CREATE TABLE loop_runs (id, goal_id);
            CREATE TABLE worker_leases (id, loop_run_id, role, metadata);
            CREATE TABLE tasks (id, status);
            INSERT INTO specialist_panels VALUES ('p', '2026-12-11');
            INSERT INTO self_improvements VALUES ('s','p','infra_failed');
            INSERT INTO goals VALUES ('g','s');
            INSERT INTO loop_runs VALUES ('r','g');
            INSERT INTO tasks VALUES ('done','completed'), ('failed','failed');
        ''')
        checks = [dict(name='test:changed', timed_out=True)] * 2
        for role, task, evidence in [('maker', 'done', checks), ('checker', 'done', checks),
                                     ('maker', 'failed', checks), ('maker', 'done', [])]:
            meta = json.dumps(dict(execution_task_id=task, deterministic_checks=evidence))
            db.execute("INSERT INTO worker_leases VALUES (NULL,'r',?,?)", (role, meta))
        db.execute('PRAGMA query_only=ON')
        self.assertEqual(summarize(db.execute(probe['COHORT'], {'at': '2026-12-12'}))['leases'], 1)
        self.assertEqual(summarize(db.execute(probe['COHORT'], {'at': '2026-12-25'}))['leases'], 0)


if __name__ == '__main__':
    unittest.main()
