"""Offline bounded simulation. Run only on a Linux test workstation."""
import argparse
import json
import os
import re
import subprocess
import time
import uuid

CHILD = """
import os, pathlib, sys, time
group = open('/proc/self/cgroup').read().strip().split('::')[1]
cg = pathlib.Path('/sys/fs/cgroup' + group)
limits = [int((cg / name).read_text()) for name in ('memory.max','memory.swap.max','pids.max')]
if group == sys.argv[2] or limits != [67108864, 0, 4]:
    sys.exit(71)
print('ready', flush=True)
mode = sys.argv[1]
if mode == 'oom':
    data = bytearray(96 * 1024 * 1024)
elif mode == 'timeout':
    time.sleep(5)
elif mode == 'unknown':
    os.kill(os.getpid(), 9)
elif mode == 'application_error':
    sys.exit(23)
elif mode == 'success':
    print('verified-control', flush=True)
else:
    sys.exit(72)
"""
EXPECTED = {'oom': 'oom-kill', 'timeout': 'timeout', 'success': 'success',
            'application_error': 'exit-code', 'unknown': 'signal'}


def run(mode):
    group = open('/proc/self/cgroup').read().strip().split('::')[1]
    unit = 'flo-probe-' + uuid.uuid4().hex + '.service'
    cmd = ['systemd-run', '--user', '--wait', '--collect', '--pipe', '--unit='+unit,
           '-p', 'MemoryMax=64M', '-p', 'MemorySwapMax=0', '-p', 'TasksMax=4',
           '-p', 'RuntimeMaxSec=1', '-p', 'TimeoutStopSec=1', '-p', 'OOMPolicy=kill',
           '/usr/bin/python3', '-I', '-c', CHILD, mode, group]
    start = time.monotonic_ns()
    proc = subprocess.run(cmd, capture_output=True, text=True, timeout=10,
                          env={**os.environ, 'LC_ALL':'C', 'SYSTEMD_COLORS':'0'})
    ms = (time.monotonic_ns()-start)/1e6
    def field(pattern):
        match = re.search(pattern, proc.stderr)
        return match[1] if match else None
    result = field(r'Finished with result: ([a-z-]+)')
    control = proc.stdout.splitlines() == ['ready', 'verified-control']
    if (result != EXPECTED[mode] or not proc.stdout.startswith('ready\n')
            or (proc.returncode == 0) != (mode == 'success') or control != (mode == 'success')):
        raise RuntimeError((mode, proc.returncode, result, proc.stderr[-400:]))
    return dict(result=result, exit=proc.returncode, verified=control,
                cpu=field(r'CPU time consumed: (.+)'), peak=field(r'Memory peak: (.+)'), ms=ms)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(allow_abbrev=False)
    parser.add_argument('--apply', action='store_true')
    if not parser.parse_args().apply:
        print('Dry run on local Linux workstation: systemd-run --user --wait --collect '
              '--pipe, fixed Python children, 64 MiB, 1s per unit, 15 transient units')
    else:
        pid = os.getpid()
        for _ in range(3):
            for case in ('application_error', 'unknown', 'timeout', 'oom', 'success'):
                record = run(case)
                if pid != os.getpid():
                    raise RuntimeError('supervisor changed')
                print(json.dumps(dict(expected=case, observed=record)), flush=True)
