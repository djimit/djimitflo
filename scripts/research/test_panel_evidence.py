import sqlite3
import unittest

from panel_evidence import report


class PanelEvidence(unittest.TestCase):
    def setUp(self):
        self.db = sqlite3.connect(":memory:")
        self.addCleanup(self.db.close)
        self.db.executescript("""
            CREATE TABLE specialist_panels(id, metadata);
            CREATE TABLE memory_candidates(id, metadata, status, memory_type);
            CREATE TABLE judgments(subject_id,reason,created_at,judgment,subject_type,decision);
            CREATE TABLE specialist_reviews(panel_id,evidence_refs_json,updated_at,status);
            CREATE TABLE self_improvements(panel_id,id,status);
            CREATE TABLE goals(id,improvement_id);
            CREATE TABLE loop_runs(id,goal_id,created_at,status);
            CREATE TABLE worker_leases(loop_run_id,role,status,runtime,updated_at);
            INSERT INTO judgments VALUES ('p','a.md@0.45 b.md@0.40','2026-01-02 12:00:00',
              'kb_retrieval','specialist_panel','yes');
            INSERT INTO specialist_reviews VALUES ('p','["kb:a.md","kb:a.md"]','2026-01-02T12:01:00Z','submitted');
            INSERT INTO self_improvements VALUES ('p','i','verified');
            INSERT INTO goals VALUES ('g','i');
            INSERT INTO loop_runs VALUES ('r','g','2026-01-02 12:02:00','completed');
            INSERT INTO worker_leases VALUES ('r','maker','completed','opencode','2026-01-02 12:03:00');
        """)

    def test_duplicates_and_noncausal_association(self):
        self.db.execute("INSERT INTO specialist_reviews SELECT * FROM specialist_reviews")
        self.db.execute("PRAGMA query_only=ON")
        result = report(self.db)
        self.assertEqual(result["matching_proposals_currently_verified"], 1)
        self.assertEqual(result["exact_match_panels"], 1)
        self.assertEqual(result["later_run_states"], {"completed": 1})
        self.assertIsNone(result["causal_gain"])

    def test_annotated_is_separate_and_prefixes_do_not_match(self):
        for ref, count in [('a.md: note', 1), ('a.md note', 1), ('a.md.bak', 0), ('other.md', 0)]:
            self.db.execute("UPDATE specialist_reviews SET evidence_refs_json=?", ('["kb:' + ref + '"]',))
            result = report(self.db)
            self.assertEqual(result["exact_match_panels"], 0)
            self.assertEqual(result["including_annotated_panels"], count)

    def test_unrelated_future_and_unreadable_evidence(self):
        for change in ["subject_id='other'", "created_at='2026-01-02 12:01:00'",
                       "created_at='2026-01-02 12:05:00'", "reason='folder a.md@0.45'"]:
            self.db.execute("UPDATE judgments SET " + change)
            self.assertEqual(report(self.db)["linked_proposals"], 0)
            self.db.rollback()
        self.db.execute("UPDATE specialist_reviews SET evidence_refs_json='bad'")
        self.assertEqual(report(self.db)["malformed_reviews"], 1)

    def test_manual_prepared_or_earlier_run(self):
        for change in ["runtime='manual'", "status='prepared'", "role='checker'"]:
            self.db.execute("UPDATE worker_leases SET " + change)
            self.assertEqual(report(self.db)["with_completed_nonmanual_maker"], 0)
            self.db.rollback()
        self.db.execute("UPDATE loop_runs SET created_at='2026-01-02 11:00:00'")
        self.assertEqual(report(self.db)["proposals_with_later_run"], 0)

    def test_require_reciprocal_memory_identity(self):
        self.db.execute("""INSERT INTO specialist_panels VALUES ('p','{"memory_candidate_id":"m"}')""")
        self.db.execute("""INSERT INTO memory_candidates VALUES
            ('m','{"review_panel_id":"other"}','promoted','operational_memory')""")
        self.assertEqual(report(self.db)["citing_memory_panels"], 0)
        self.db.execute("""UPDATE memory_candidates SET metadata='{"review_panel_id":"p"}'""")
        result = report(self.db)
        self.assertEqual(result["citing_memory_panels"], 1)
        self.assertEqual(result["promoted_operational_memory_panels"], 1)
