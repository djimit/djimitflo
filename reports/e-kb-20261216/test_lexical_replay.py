from contextlib import closing
import importlib.util
import sqlite3
import tempfile
import unittest
from pathlib import Path


spec = importlib.util.spec_from_file_location("lexical_replay", Path(__file__).with_name("lexical-replay.py"))
pilot = importlib.util.module_from_spec(spec)
spec.loader.exec_module(pilot)


class ReplayTest(unittest.TestCase):
    def test_only_approved_current_content_inside_checked_window_is_indexed(self):
        with tempfile.TemporaryDirectory() as folder:
            ledger = Path(folder) / "ledger.sqlite"
            with closing(sqlite3.connect(ledger)) as db, db:
                db.executescript("""
                    create table kb_pages(path, title, body, sha, quarantined_at);
                    create table judgments(subject_id, state_hash, decision, judgment, subject_type, created_at);
                    create table specialist_panels(id, topic, context_json, created_at);
                    create table specialist_reviews(panel_id, evidence_refs_json, created_at);
                """)
                for path, title, body, blocked, verdict in [
                    ("a.md", "Good", "word", None, "yes"),
                    ("b.md", "Other", "word", "blocked", "yes"),
                    ("c.md", "Other", "word", None, "no"),
                    ("d.md", "Other", " " * 4000 + "outside", None, "yes"),
                    ("e.md", "x" * 4100, "", None, "yes"),
                    ("f.md", "Other", "changed", None, "yes"),
                ]:
                    db.execute("insert into kb_pages values(?,?,?,?,?)",
                               (path, title, body, pilot.sha(body) if path != "f.md" else pilot.sha("old"), blocked))
                    checked = pilot.js_prefix(title + "\n" + body, 4000)
                    db.execute("insert into judgments values(?,?,?, 'content_safety','kb_page',0)",
                               (path, pilot.sha(checked)[:16], verdict))
                db.executemany("insert into specialist_panels values (?, 'topic', '{}', ?)",
                               [("old", "2026-11-22"), ("new", "2026-11-23"), ("late_review", "2026-11-22")])
                db.executemany("insert into specialist_reviews values (?, '[]', ?)",
                               [("old", "2026-11-22"), ("new", "2026-11-23"), ("late_review", "2026-11-24")])
            before = ledger.read_bytes()
            result = pilot.replay(ledger, False)
            self.assertEqual(1, result["pages"])
            self.assertIsNone(result["matched_cited_queries_at_5"])
            self.assertEqual(3, result["panel_queries"])
            historical = pilot.replay(ledger, False, historical=True)
            self.assertEqual(1, historical["panel_queries"])
            self.assertEqual(result["corpus_sha256"], historical["corpus_sha256"])
            self.assertEqual(before, ledger.read_bytes())
