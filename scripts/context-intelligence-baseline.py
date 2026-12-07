"""Measure exact declaration discovery on public, fixed development probes in a committed snapshot."""
import hashlib
import json
import os
import statistics
import subprocess
import sys
import time


# Public known-item development queries; answers come from the inspected source tree.
PROBES = {
    "rankContextResults": "context-injection-service.ts",
    "evaluateRetrieval": "retrieval-eval.ts",
    "reciprocalRankFusion": "retrieval-eval.ts",
    "scoreE1": "retrieval-eval.ts",
    "pairedBootstrapCI": "retrieval-eval.ts",
}
GIT = ["git", "--no-replace-objects"]
GIT_ENV = {**os.environ, "GIT_NO_LAZY_FETCH": "1"}
SCOPE = "packages/server/src/services"


def git(*args):
    return subprocess.check_output([*GIT, *args], timeout=10, env=GIT_ENV)


def main():
    if len(sys.argv) != 3 or sys.argv[1] not in ("literal", "identifier") or sys.argv[2] != "53c844c48fd508433a1377e86e2c41c03c098e80":
        raise SystemExit("usage: context-intelligence-baseline.py literal|identifier 53c844c48fd508433a1377e86e2c41c03c098e80")
    strategy = sys.argv[1]
    sha = git("rev-parse", sys.argv[2] + "^{commit}").decode().strip()
    rows = []
    for query, answer in PROBES.items():
        durations = []
        # Fetched lines are discarded after hashing. Git object search ignores working-tree symlinks.
        pattern = ["-F", f"export function {query}("] if strategy == "literal" else ["-E", f"export function {query}[(<]"]
        for _ in range(3):
            start = time.perf_counter()
            result = subprocess.run([*GIT, "grep", "--no-textconv", "--no-color", "-n", *pattern,
                                     sha, "--", SCOPE + "/*.ts"], capture_output=True, timeout=10, env=GIT_ENV)
            durations.append(round(1000 * (time.perf_counter() - start), 3))
            if result.returncode not in (0, 1):
                raise RuntimeError("git grep failed")
        matches = []
        for line in result.stdout.splitlines():
            _, path, number, snippet = line.split(b":", 3)
            matches.append({"path": path.decode(), "line": int(number), "line_sha256": hashlib.sha256(snippet).hexdigest()})
        rows.append({"query": query, "matches": matches, "expected_path_found": any(
            m["path"] == f"{SCOPE}/{answer}" for m in matches), "elapsed_ms": durations})
    print(json.dumps({"snapshot": sha, "scope": SCOPE, "strategy": strategy,
                      "status": "development_probe", "median_ms": statistics.median(
                          v for row in rows for v in row["elapsed_ms"]), "rows": rows,
                      "verified_task_success": None, "cost_per_verified_task": None}, indent=2))
    return int(any(not row["expected_path_found"] for row in rows))


if __name__ == "__main__":
    raise SystemExit(main())
