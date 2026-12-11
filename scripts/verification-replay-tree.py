"""Offline, local-only tracked-source projection for independent verification.
Capture and restore never execute repository scripts. See docs/research/verification-replay/inputs.md.
"""
import argparse
import base64
import contextlib
import hashlib
import json
import os
from pathlib import Path
import re
import resource
import shutil
import stat
import subprocess
import sys
import tempfile
import time

MAX_FILE = 1 << 20
MAX_SELECTED = 4 << 20
MAX_BASE = 128 << 20
MAX_OUTPUT = 160 << 20
OID = re.compile(r'[0-9a-f]{40}')
# An explicit source allowlist. Ambiguous names, config, hidden files and generated
# credentials need separate review and have no path through this research tool.
SOURCE = re.compile(r'[A-Za-z0-9_-]+(?:[./][A-Za-z0-9_-]+)*\.(?:[cm]?[jt]sx?|py|go|rs|java|cs|sh|c|h|cpp)')
SENSITIVE = re.compile(r'(?:secret|credential|password|token|keychain|keystore|private[-_]?key|id_rsa)', re.I)
MATERIAL = re.compile(rb'-----BEGIN [^-\r\n]*PRIVATE KEY-----|\b(?:gh[pousr]_[A-Za-z0-9]{20,}|AKIA[A-Z0-9]{16}|sk-[A-Za-z0-9_-]{20,})')
CHECKOUT_ENV = {'PATH': os.defpath, 'LANG': 'C', 'HOME': '/nonexistent',
                'GIT_CONFIG_GLOBAL': '/dev/null', 'GIT_CONFIG_NOSYSTEM': '1',
                'GIT_NO_REPLACE_OBJECTS': '1', 'GIT_NO_LAZY_FETCH': '1',
                'GIT_ALLOW_PROTOCOL': '', 'GIT_TERMINAL_PROMPT': '0'}


def require(ok, message):
    if not ok:
        raise ValueError(message)


def digest(data):
    return hashlib.sha256(data).hexdigest()


def valid_path(name):
    require(isinstance(name, str) and len(name) <= 256 and SOURCE.fullmatch(name)
            and not SENSITIVE.search(name) and all(part not in ('node_modules', 'vendor') for part in name.split('/')),
            'unsupported or sensitive source path')


def bounded_file(root, name, maximum):
    """Open relative to pinned directories; never follow links or block on a FIFO."""
    with contextlib.ExitStack() as stack:
        def opened(path, flags, parent=None):
            fd = os.open(path, flags | os.O_NOFOLLOW, dir_fd=parent)
            stack.callback(os.close, fd)
            return fd
        directory = opened(root, os.O_RDONLY | os.O_DIRECTORY)
        parts = name.split('/')
        for part in parts[:-1]:
            directory = opened(part, os.O_RDONLY | os.O_DIRECTORY, directory)
        fd = opened(parts[-1], os.O_RDONLY | os.O_NONBLOCK, directory)
        before = os.fstat(fd)
        require(stat.S_ISREG(before.st_mode) and before.st_nlink == 1 and before.st_size <= maximum,
                'source must be an unaliased bounded regular file')
        with os.fdopen(os.dup(fd), 'rb') as f:
            data = f.read(maximum + 1)
        after = os.fstat(fd)
        require(len(data) == before.st_size and before.st_mtime_ns == after.st_mtime_ns
                and before.st_ctime_ns == after.st_ctime_ns, 'source changed during capture')
        return data, '100755' if before.st_mode & stat.S_IXUSR else '100644'


def run(args):
    deadline = time.monotonic() + 60
    def git(cwd, *argv, data=None, env=None, output=None):
        def limit():
            resource.setrlimit(resource.RLIMIT_FSIZE, (MAX_OUTPUT, MAX_OUTPUT))
        with tempfile.TemporaryFile() as tmp:
            out = tmp if output is None else output
            subprocess.run(['git', '--no-pager', '-c', 'core.hooksPath=/dev/null', '-C', str(cwd), *argv],
                           input=data, stdin=subprocess.DEVNULL if data is None else None,
                           stdout=out, stderr=subprocess.DEVNULL, env=env or CHECKOUT_ENV,
                           timeout=max(0.001, deadline - time.monotonic()), preexec_fn=limit, check=True)
            if output is None:
                require(tmp.tell() <= (8 << 20), 'Git metadata too large')
                tmp.seek(0)
                return tmp.read()
    repo = args.approved_checkout.resolve(strict=True)
    require(repo == Path(os.fsdecode(git(repo, 'rev-parse', '--show-toplevel')).strip()).resolve(), 'expected checkout root')
    common = Path(os.fsdecode(git(repo, 'rev-parse', '--path-format=absolute', '--git-common-dir')).strip()).resolve()
    require(os.pathsep not in str(common) and '\n' not in str(common), 'ambiguous object-store path')
    scope = digest(os.fsencode(common))
    output = args.output.absolute()
    parent = output.parent.resolve(strict=True)
    owner = parent.stat()
    require(owner.st_uid == os.getuid() and not owner.st_mode & 0o022, 'output parent must be user-owned and private to writes')
    for directory in (parent, *parent.parents):
        checkout_marker = os.path.lexists(directory / '.git')
        bare_store = ((directory / 'HEAD').exists() and (directory / 'objects').is_dir()
                      and (directory / 'refs').is_dir())
        require(not checkout_marker and not bare_store, 'output must be outside all Git checkouts and stores')
    require(not parent.is_relative_to(repo) and not parent.is_relative_to(common), 'output must be outside source checkout and Git store')
    output = parent / output.name
    require(not os.path.lexists(output), 'output already exists')

    with tempfile.TemporaryDirectory(dir=parent, prefix='.replay-') as scratch:
        scratch = Path(scratch)
        # Read only reachable base objects through an otherwise empty config and index.
        db = scratch / 'objects-repo'
        git(scratch, 'init', '-q', '--bare', '--template=', str(db))
        env = dict(CHECKOUT_ENV, GIT_ALTERNATE_OBJECT_DIRECTORIES=str(common / 'objects'))
        if args.action == 'capture':
            names = args.path
            base = args.base
            require(isinstance(base, str) and OID.fullmatch(base)
                    and git(repo, 'rev-parse', '--verify', 'HEAD').decode().strip() == base, 'base is not the pinned checkout HEAD')
        else:
            raw, _ = bounded_file(args.artifact.parent.resolve(strict=True), args.artifact.name, 6 << 20)
            require(re.fullmatch(r'[0-9a-f]{64}', args.expect_sha256) and digest(raw) == args.expect_sha256,
                    'artifact digest mismatch')
            manifest = json.loads(raw)
            require(manifest['format'] == 1 and manifest['scope'] == scope, 'artifact repository or format mismatch')
            base = manifest['base']
            names = list(manifest['sources'])
        require(isinstance(base, str) and OID.fullmatch(base) and 0 < len(names) <= 64
                and len(set(names)) == len(names), 'invalid base or path set')
        for name in names:
            valid_path(name)
        git(db, 'read-tree', base + '^{tree}', env=env)
        sources = {}
        total = 0
        for name in sorted(names):
            entry = git(db, '--literal-pathspecs', 'ls-tree', '-z', base, '--', name, env=env)
            require(re.fullmatch(rb'100(?:644|755) blob [0-9a-f]{40}\t' + re.escape(name.encode()) + rb'\x00', entry),
                    'source path must be a regular file tracked at the pinned base')
            if args.action == 'capture':
                content, mode = bounded_file(repo, name, MAX_FILE)
            else:
                item = manifest['sources'][name]
                content = base64.b64decode(item['data'], validate=True)
                mode = item['mode']
            total += len(content)
            require(mode in ('100644', '100755') and len(content) <= MAX_FILE and total <= MAX_SELECTED
                    and b'\x00' not in content and not MATERIAL.search(content), 'source size, classification or mode refused')
            blob = git(db, 'hash-object', '-w', '--stdin', data=content, env=env).decode().strip()
            git(db, 'update-index', '--add', '--cacheinfo', f'{mode},{blob},{name}', env=env)
            if args.action == 'capture':
                sources[name] = dict(mode=mode, data=base64.b64encode(content).decode())
        tree = git(db, 'write-tree', env=env).decode().strip()
        receipt = dict(base=base, projected_tree=tree, projected_tree_basis='raw_source_bytes', paths=len(names))
        if args.action == 'capture':
            raw = json.dumps(dict(format=1, scope=scope, base=base, tree=tree, sources=sources),
                             sort_keys=True, separators=(',', ':')).encode()
            artifact = scratch / 'artifact'
            artifact.write_bytes(raw)
            artifact.chmod(0o600)
            os.link(artifact, output)
            print(json.dumps(dict(receipt, manifest_sha256=digest(raw))))
            return
        require(tree == manifest['tree'], 'projected Git tree mismatch')
        listing = git(db, 'ls-tree', '-r', '-l', '-z', tree, env=env).split(b'\x00')[:-1]
        require(len(listing) <= 30000 and sum(int(row.split(b'\t', 1)[0].split()[-1]) for row in listing) <= MAX_BASE,
                'base exceeds offline checkout budget')
        # Export only reachable objects, never the source object database or its alternates.
        # The shallow base commit is stored separately so unrelated parent history is excluded.
        pack = scratch / 'snapshot.pack'
        with pack.open('wb') as f:
            git(db, 'pack-objects', '--revs', '--stdout', '--threads=1',
                data=(base + '^{tree}\n' + tree + '\n').encode(), env=env, output=f)
        base_bytes = git(db, 'cat-file', 'commit', base, env=env)
        # mkdir is exclusive. Never restore over any pre-existing file or directory.
        output.mkdir(mode=0o700)
        try:
            checkout = output / 'checkout'
            git(output, 'init', '-q', '--template=', str(checkout))
            pack_dir = checkout / '.git' / 'objects' / 'pack'
            pack_name = pack_dir / 'snapshot.pack'
            pack.rename(pack_name)
            git(checkout, 'index-pack', '--index-version=2', str(pack_name))
            require(git(checkout, 'hash-object', '-w', '-t', 'commit', '--stdin', data=base_bytes).decode().strip() == base,
                    'base object mismatch')
            (checkout / '.git' / 'shallow').write_text(base + '\n')
            git(checkout, 'update-ref', '--no-deref', 'HEAD', base)
            # A repo-local link may dangle in the fresh capsule. Refuse absolute
            # targets; validate real link chains inside the private output afterwards.
            links = []
            for row in listing:
                meta, name = row.split(b'\t', 1)
                if meta.startswith(b'120000 '):
                    target = os.fsdecode(git(db, 'cat-file', 'blob', meta.split()[2].decode(), env=env))
                    link = checkout / os.fsdecode(name)
                    require(not os.path.isabs(target), 'base contains an absolute symlink')
                    links.append(link)
            git(checkout, 'read-tree', tree)
            git(checkout, 'checkout-index', '--all')
            missing_links = 0
            for link in links:
                dest = link.resolve()
                git_dir = checkout / '.git'
                enters_git = any(p.exists() and p.samefile(git_dir) for p in (dest, *dest.parents))
                require(dest.is_relative_to(output) and not enters_git, 'symlink leaves private capsule or enters Git metadata')
                missing_links += not dest.exists()
            for name in names:
                actual, mode = bounded_file(checkout, name, MAX_FILE)
                require(actual == base64.b64decode(manifest['sources'][name]['data'])
                        and mode == manifest['sources'][name]['mode'], 'checkout conversion changed selected source bytes')
            # Leave HEAD and the index at the original base for changed-test discovery.
            git(checkout, 'read-tree', base)
            print(json.dumps(dict(receipt, checkout=str(checkout), unavailable_links=missing_links)))
        except BaseException:
            shutil.rmtree(output)
            raise


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    sub = parser.add_subparsers(dest='action', required=True)
    for action in ('capture', 'restore'):
        cmd = sub.add_parser(action)
        cmd.add_argument('--approved-checkout', required=True, type=Path)
        cmd.add_argument('--output', required=True, type=Path)
        if action == 'capture':
            cmd.add_argument('--base', required=True)
            cmd.add_argument('--path', required=True, action='append')
        else:
            cmd.add_argument('--artifact', required=True, type=Path)
            cmd.add_argument('--expect-sha256', required=True)
    args = parser.parse_args()
    try:
        run(args)
    except (ValueError, KeyError, TypeError, OSError, subprocess.SubprocessError) as exc:
        # Never echo Git commands, input payloads or candidate source in diagnostics.
        sys.exit(f"verification replay refused ({type(exc).__name__}): " +
                 (str(exc) if type(exc) is ValueError else 'invalid input or operation failed'))


if __name__ == '__main__':
    main()
