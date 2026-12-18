import sqlite3
import unittest

from episodic_replay import SQL, evaluate, fingerprint


def example(title, asked, file='a', content='alpha'):
    return dict(id=str(asked), title=title, description='body', source='loop',
                fingerprint=fingerprint('loop', title, 'body'), file=file, content=content,
                asked=asked, started=asked+1, promoted=asked+2, modified=asked+2)


class ReplayTests(unittest.TestCase):
    def test_strict_cutoff_and_edited_content(self):
        for modified in (5, 6):
            result = evaluate([dict(example('first', 1), modified=modified), example('alpha', 5)], 10)
            self.assertEqual(result['with_prior_pool'], 0)
            self.assertIsNone(result['lexical_at_5'])

    def test_duplicate_input_and_wrong_fingerprint(self):
        rows = [example('alpha', 1), example('ALPHA', 5), dict(example('next', 8), title='changed')]
        result = evaluate(rows, 20)
        self.assertEqual(result['excluded'], {'changed_input': 1})
        self.assertEqual(result['duplicate_queries'], 1)
        self.assertEqual(result['comparable'], 0)

    def test_five_slot_cutoff_and_order_invariance(self):
        rows = [example('first', 1)]
        rows.extend(example(f'other{i}', i*4, file=str(i), content='other') for i in range(1, 6))
        rows.append(example('alpha', 30))
        result = evaluate(rows, 40)
        self.assertEqual(result, evaluate(rows[::-1], 40))
        self.assertEqual(result['lexical_only'], 1)
        self.assertEqual(result['recency_at_5'], 0)
        self.assertIsNone(result['verified_gain'])

    def test_repository_wide_placeholder_is_not_a_file(self):
        marker = '(repository-wide objective; no single target file)'
        result = evaluate([example('first', 1, marker), example('alpha', 5, marker)], 10)
        self.assertEqual(result['comparable'], 0)
        self.assertEqual(result['excluded'], {'no_target_file': 2})
        self.assertIsNone(result['recency_at_5'])
        self.assertIsNone(result['lexical_at_5'])

    def test_missing_data_and_resource_limit(self):
        rows = [dict(example('first', 1), fingerprint=None), dict(example('missing', 4), promoted=None)]
        result = evaluate(rows, 20)
        self.assertEqual(result['queries'], 0)
        self.assertEqual(result['verdict'], 'INSUFFICIENT')
        with self.assertRaises(ValueError):
            evaluate(rows * 501, 20)

    def test_scope_and_current_approval_are_required(self):
        db = sqlite3.connect(':memory:')
        self.addCleanup(db.close)
        db.executescript("""
          CREATE TABLE memory_candidates(id,content,source_ref,metadata,status,promotion_status,memory_type,store,sensitivity,updated_at);
          CREATE TABLE specialist_panels(id,metadata);
          CREATE TABLE specialist_reviews(panel_id,status,evidence_refs_json);
          CREATE TABLE loop_runs(id,metadata,repository_path,organization_id,loop_name,status,findings_json,goal_id,created_at);
          CREATE TABLE goals(id,improvement_id);
          CREATE TABLE self_improvements(id,source,title,description,fingerprint,created_at);
          INSERT INTO memory_candidates VALUES ('m','alpha','loop:r',
          '{"review_panel_id":"p","loop_run_id":"r","trust_level":"validated","candidate_only":false}',
          'promoted','promoted','operational_memory','episodic','normal','2026-01-03');
          INSERT INTO specialist_panels VALUES ('p','{"memory_candidate_id":"m"}');
          INSERT INTO specialist_reviews VALUES ('p','submitted','["kb:a.md"]');
          INSERT INTO loop_runs VALUES ('r','{}','repo','org','doc-drift-and-small-fix-loop',
          'completed','[{"file":"a"}]','g','2026-01-02');
          INSERT INTO goals VALUES ('g','i');
          INSERT INTO self_improvements VALUES ('i','loop','title','description','hash','2026-01-01');
        """)
        self.assertEqual(len(db.execute(SQL, ('repo', 'org')).fetchall()), 1)
        for scope in [('elsewhere', 'org'), ('repo', 'tenant')]:
            self.assertEqual(db.execute(SQL, scope).fetchall(), [])
        for change in ["source_ref='loop:other'", "source_ref=NULL", "promotion_status='revoked'", "sensitivity='high'", "status='rejected'",
                       "metadata=json_set(metadata,'$.candidate_only',1)"]:
            db.execute('UPDATE memory_candidates SET ' + change)
            self.assertEqual(db.execute(SQL, ('repo', 'org')).fetchall(), [])
            db.rollback()
