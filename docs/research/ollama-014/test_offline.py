import sqlite3
import unittest
from pathlib import Path
from compare import classify, aggregate


class Offline(unittest.TestCase):
    def test_incomplete(self):
        for event in [{}, dict(result='signal', exit=255, verified=False),
                      dict(result='success', exit=0), dict(result='oom-kill', exit=0, verified=False),
                      dict(result='exit-code', exit=True, verified=False)]:
            self.assertEqual(classify(event), 'unknown')

    def test_attribution(self):
        self.assertEqual(classify(dict(result='oom-kill', exit=1, verified=False)), 'oom')
        self.assertEqual(classify(dict(result='timeout', exit=1, verified=False)), 'timeout')
        self.assertEqual(classify(dict(result='success', exit=0, verified=True)), 'success')

    def test_cost(self):
        miss = dict(answer=None, correct=False, ms=8, tokens=11)
        hit = dict(answer='oom', correct=True, ms=2, tokens=5)
        self.assertIsNone(aggregate([miss])['tokens_per_hit'])
        self.assertEqual(aggregate([miss, hit])['tokens_per_hit'], 16)
        self.assertEqual(aggregate([miss, hit])['ms_per_hit'], 10)
        self.assertIsNone(aggregate([dict(miss, tokens=None), hit])['tokens_per_hit'])

    def test_window(self):
        db = sqlite3.connect(':memory:')
        self.addCleanup(db.close)
        db.executescript("""
        CREATE TABLE loop_runs(id,goal_id,metadata,loop_name);
        CREATE TABLE goals(id,improvement_id);
        CREATE TABLE self_improvements(id,status);
        CREATE TABLE worker_leases(loop_run_id,role,runtime,created_at,status,metadata);
        INSERT INTO loop_runs VALUES(1,1,'{}','loop'),(2,1,'{"synthetic":true}','loop');
        INSERT INTO goals VALUES(1,1);
        INSERT INTO self_improvements VALUES(1,'verified');
        INSERT INTO worker_leases VALUES
          (1,'maker','opencode','1','failed','{"runtime_usage":{"total_tokens":8}}'),
          (1,'maker','opencode','2','completed','{"runtime_usage":{"total_tokens":5}}'),
          (2,'maker','opencode','2','failed',NULL),
          (1,'maker','opencode','3','cancelled',NULL);
        """)
        sql = Path(__file__).with_name('coverage.sql').read_text()
        def window(end):
            return db.execute(sql, dict(start='1', end=end)).fetchone()
        self.assertEqual(window('3'), ('all', 2, 2, 13, 1, 13))
        self.assertEqual(window('4'), ('all', 3, 2, 13, 1, None))
        for value in ('invalid', '{"runtime_usage":{"total_tokens":-1}}', '{"runtime_usage":{"total_tokens":true}}'):
            db.execute("UPDATE worker_leases SET metadata=? WHERE status='cancelled'", (value,))
            self.assertIsNone(window('4')[-1])
