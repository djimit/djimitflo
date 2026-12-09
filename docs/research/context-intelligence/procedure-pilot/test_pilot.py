import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path


class RuleIntegrityTest(unittest.TestCase):
    def test_optimized_python_rejects_an_unreviewed_rule_before_network(self):
        with tempfile.TemporaryDirectory() as path:
            directory = Path(path)
            shutil.copyfile(Path(__file__).with_name("pilot.py"), directory / "pilot.py")
            (directory / "reviewed-rule.txt").write_text("different rule")
            result = subprocess.run([
                sys.executable, "-O", "-c",
                "import runpy, sys; "
                "sys.addaudithook(lambda event, args: sys.exit('unexpected network') "
                "if event.startswith('socket.') else None); "
                "runpy.run_path('pilot.py', run_name='__main__')", "out.jsonl",
            ], cwd=directory, capture_output=True, text=True, timeout=5)
            self.assertNotEqual(result.returncode, 0)
            self.assertIn("reviewed rule digest mismatch", result.stderr)
            self.assertFalse((directory / "out.jsonl").exists())
