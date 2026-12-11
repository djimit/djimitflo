import hashlib
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

TOOL = Path(__file__).with_name('verification-replay-tree.py')


class ProjectionTest(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.repo = self.root / 'repo'
        self.repo.mkdir()
        self.git('init', '-q')
        self.git('config', 'user.name', 'Fixture')
        self.git('config', 'user.email', 'fixture@localhost')
        self.source = self.repo / 'code.ts'
        self.source.write_bytes(b'old\n')
        (self.repo / 'other.ts').write_bytes(b'base only\n')
        self.git('add', '--', 'code.ts', 'other.ts')
        self.git('commit', '-qm', 'Fixture')
        self.base = self.git('rev-parse', 'HEAD').decode().strip()
        self.artifact = self.root / 'artifact'
        self.output = self.root / 'restore'

    def git(self, *args, cwd=None):
        return subprocess.check_output(['git', '-c', 'core.hooksPath=/dev/null', '-C', str(cwd or self.repo), *args])

    def invoke(self, action, *args):
        return subprocess.run([sys.executable, str(TOOL), action, '--approved-checkout', str(self.repo), *map(str, args)],
                              capture_output=True, timeout=60)

    def capture(self, *paths):
        args = [v for p in paths or ('code.ts',) for v in ('--path', p)]
        return self.invoke('capture', '--base', self.base, '--output', self.artifact, *args)

    def restore(self, digest):
        return self.invoke('restore', '--artifact', self.artifact, '--expect-sha256', digest, '--output', self.output)

    def test_roundtrip_pinned_tree_staged_unstaged_and_no_private_inputs(self):
        self.source.write_bytes(b'staged\n')
        self.git('add', '--', 'code.ts')
        content = b'working bytes with spaces   \r\n'
        self.source.write_bytes(content)
        self.source.chmod(0o755)
        (self.repo / 'local-secret').write_bytes(b'private')
        (self.repo / 'other.ts').write_bytes(b'unselected')
        before = self.git('status', '--porcelain')
        result = self.capture()
        self.assertEqual(result.returncode, 0, result.stderr)
        receipt = json.loads(result.stdout)
        self.assertEqual(self.capture().returncode, 1)
        self.assertEqual(self.restore('1' * 64).returncode, 1)
        self.assertFalse(self.output.exists())
        self.source.write_bytes(b'changed later')
        restored = self.restore(receipt['manifest_sha256'])
        self.assertEqual(restored.returncode, 0, restored.stderr)
        path = self.output / 'checkout'
        self.assertEqual((path / 'code.ts').read_bytes(), content)
        self.assertTrue(os.access(path / 'code.ts', os.X_OK))
        self.assertEqual((path / 'other.ts').read_bytes(), b'base only\n')
        self.assertFalse((path / 'local-secret').exists())
        self.assertFalse((path / '.git/objects/info/alternates').exists())
        self.assertEqual(self.git('status', '--porcelain', cwd=path), b' M code.ts\n')
        self.git('add', '--', 'code.ts', cwd=path)
        self.assertEqual(self.git('write-tree', cwd=path).decode().strip(), receipt['projected_tree'])
        self.assertNotEqual(self.restore(receipt['manifest_sha256']).returncode, 0)
        self.assertEqual(self.git('status', '--porcelain'), before)

    def test_raw_tree_survives_when_git_normalizes_the_only_change(self):
        (self.repo / '.gitattributes').write_text('*.ts text eol=lf\n')
        self.git('add', '--', '.gitattributes')
        self.git('commit', '-qm', 'Normalize TypeScript line endings')
        self.base = self.git('rev-parse', 'HEAD').decode().strip()
        self.source.write_bytes(b'old\r\n')
        captured = self.capture()
        self.assertEqual(captured.returncode, 0, captured.stderr)
        receipt = json.loads(captured.stdout)
        restored = self.restore(receipt['manifest_sha256'])
        self.assertEqual(restored.returncode, 0, restored.stderr)
        report = json.loads(restored.stdout)
        checkout = self.output / 'checkout'
        self.assertEqual((checkout / 'code.ts').read_bytes(), self.source.read_bytes())
        self.assertEqual(report['projected_tree'], receipt['projected_tree'])
        self.git('-c', 'core.safecrlf=false', 'add', '--', 'code.ts', cwd=checkout)
        self.assertEqual(self.git('diff', '--cached', '--name-only', cwd=checkout), b'')
        normalized_tree = self.git('write-tree', cwd=checkout).decode().strip()
        self.assertNotEqual(normalized_tree, report['projected_tree'])
        for record in (receipt, report):
            self.assertEqual(record['projected_tree_basis'], 'raw_source_bytes')

    def test_scope_and_nonregular_sources_refused(self):
        for bad in ('missing.ts', '../code.ts', '.env', 'auth/token.ts', 'node_modules/item.ts'):
            with self.subTest(path=bad):
                self.assertNotEqual(self.capture(bad).returncode, 0)
                self.assertFalse(self.artifact.exists())
        self.assertNotEqual(self.capture('code.ts', 'code.ts').returncode, 0)
        self.source.unlink()
        self.source.symlink_to(self.root / 'outside')
        self.assertNotEqual(self.capture().returncode, 0)
        self.assertFalse(self.artifact.exists())
        self.source.unlink()
        other = self.root / 'outside'
        other.write_text('not a permitted tracked source')
        os.link(other, self.source)
        self.assertNotEqual(self.capture().returncode, 0)
        self.source.unlink()
        self.source.write_text('-----BEGIN PRIVATE KEY-----')
        self.assertNotEqual(self.capture().returncode, 0)

    def test_escaping_baseline_symlink_is_refused_without_partial_checkout(self):
        (self.repo / 'outside').symlink_to('../../outside')
        self.git('add', '--', 'outside')
        self.git('commit', '-qm', 'Fixture link')
        self.base = self.git('rev-parse', 'HEAD').decode().strip()
        result = self.capture()
        self.assertEqual(result.returncode, 0, result.stderr)
        receipt = json.loads(result.stdout)
        self.assertNotEqual(self.restore(receipt['manifest_sha256']).returncode, 0)
        self.assertFalse(self.output.exists())

    def test_symlink_within_capsule_does_not_import_neighbouring_workspace(self):
        (self.root / 'sibling.ts').write_text('must not import')
        (self.repo / 'sibling').symlink_to('../sibling.ts')
        self.git('add', '--', 'sibling')
        self.git('commit', '-qm', 'Fixture link')
        self.base = self.git('rev-parse', 'HEAD').decode().strip()
        result = self.capture()
        self.assertEqual(result.returncode, 0, result.stderr)
        restored = self.restore(json.loads(result.stdout)['manifest_sha256'])
        self.assertEqual(restored.returncode, 0, restored.stderr)
        self.assertEqual(json.loads(restored.stdout)['unavailable_links'], 1)
        self.assertFalse((self.output / 'checkout/sibling').exists())

    def test_output_is_refused_in_an_unrelated_repo_linked_worktree_and_bare_store(self):
        other = self.root / 'other'
        sibling = self.root / 'sibling'
        bare = self.root / 'bare'
        self.git('init', '-q', str(other), cwd=self.root)
        self.git('worktree', 'add', '-q', '--detach', str(sibling), 'HEAD')
        self.git('init', '--bare', '-q', str(bare), cwd=self.root)
        for directory in (other, sibling, bare):
            with self.subTest(path=directory.name):
                nested = directory / 'existing'
                nested.mkdir()
                self.artifact = nested / 'private-source.json'
                self.assertNotEqual(self.capture().returncode, 0)
                self.assertFalse(self.artifact.exists())

    def test_link_entering_git_metadata_refuses_restore(self):
        target = '.Git/objects' if (self.repo / '.Git').exists() else '.git/objects'
        (self.repo / 'objects-link').symlink_to(target)
        self.git('add', '--', 'objects-link')
        self.git('commit', '-qm', 'Fixture link')
        self.base = self.git('rev-parse', 'HEAD').decode().strip()
        result = self.capture()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertNotEqual(self.restore(json.loads(result.stdout)['manifest_sha256']).returncode, 0)
        self.assertFalse(self.output.exists())

    def test_wrong_repository_and_forged_tree_refused(self):
        result = self.capture()
        self.assertEqual(result.returncode, 0, result.stderr)
        receipt = json.loads(result.stdout)
        clone = self.root / 'other-repo'
        self.git('clone', '-q', '--no-local', str(self.repo), str(clone), cwd=self.root)
        self.repo = clone
        self.assertNotEqual(self.restore(receipt['manifest_sha256']).returncode, 0)
        self.repo = self.root / 'repo'
        data = json.loads(self.artifact.read_bytes())
        data['tree'] = '0' * 40
        self.artifact.write_text(json.dumps(data))
        self.assertNotEqual(self.restore(hashlib.sha256(self.artifact.read_bytes()).hexdigest()).returncode, 0)
        self.assertFalse(self.output.exists())


if __name__ == '__main__':
    unittest.main()
