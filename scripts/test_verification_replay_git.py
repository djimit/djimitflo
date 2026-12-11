"""Contract proof for the tracked-file Git primitive in WorktreeManager.

Only generated fixtures enter this offline test. The published tree ID pins the
candidate bytes checked in an isolated object store. The real runtime still
needs its own authorized, pre-check seal and immutable retention boundary.
"""
import os
from pathlib import Path
import subprocess
import tempfile
import unittest


class TrackedReplayTest(unittest.TestCase):
    def test_scoped_binary_patch_restores_staged_and_unstaged_bytes(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            env = {'PATH': os.environ['PATH'], 'HOME': tmp, 'GIT_CONFIG_NOSYSTEM': '1',
                   'GIT_ALLOW_PROTOCOL': 'file', 'GIT_TERMINAL_PROMPT': '0'}

            def git(cwd, *args, data=None):
                return subprocess.run(['git', '-c', 'core.hooksPath=/dev/null', '-C', str(cwd), *args],
                                      input=data, capture_output=True, check=True, env=env).stdout

            source = root / 'source'
            source.mkdir()
            git(source, 'init', '-q')
            target = 'fixture.bin'
            (source / target).write_bytes(b'base\0\n')
            git(source, 'add', '--', target)
            git(source, '-c', 'user.name=Verifier', '-c', 'user.email=verifier@localhost',
                'commit', '-qm', 'Fixture base')
            replica = root / 'replica'
            git(root, 'clone', '-q', '--no-local', str(source), str(replica))
            (source / target).write_bytes(b'staged\0\n')
            git(source, 'add', '--', target)
            final_bytes = b'working\0  \r\n'
            (source / target).write_bytes(final_bytes)
            (source / 'untracked').write_bytes(b'out of scope')
            patch = git(source, '--literal-pathspecs', 'diff', '--binary', 'HEAD', '--', target)
            git(replica, 'apply', '--index', '--binary', '-', data=patch)
            # Compare the complete projected tree, not the patch or HEAD's digest.
            tree = git(replica, 'write-tree')
            git(source, '--literal-pathspecs', 'add', '--', target)
            self.assertEqual(git(source, 'write-tree'), tree)
            self.assertEqual((replica / target).read_bytes(), final_bytes)
            self.assertFalse((replica / 'untracked').exists())
            (replica / target).write_bytes(b'different')
            git(replica, 'add', '--', target)
            self.assertNotEqual(git(replica, 'write-tree'), tree)


if __name__ == '__main__':
    unittest.main()
