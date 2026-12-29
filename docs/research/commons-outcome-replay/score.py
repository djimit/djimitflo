"""Score a frozen observations.sql JSON export in a full Djimitflo Git checkout."""
import collections
import datetime
import json
import re
import statistics
import subprocess
import sys

REVISION = "3975838a7f7b96d0021fc935c03b2aa6450ea808"


def git(*args):
    return subprocess.check_output(["git", *args], text=True)


def timestamp(value):
    return datetime.datetime.fromisoformat(value.replace("Z", "+00:00")).timestamp()


def score(rows):
    commits = collections.defaultdict(list)
    for line in git("log", "--first-parent", "--format=%H%x09%ct%x09%s", REVISION).splitlines():
        sha, when, subject = line.split("\t", 2)
        match = re.search(r"(?:\(#(\d+)\)$|^Merge pull request #(\d+)\b)", subject)
        if match:
            commits[next(v for v in match.groups() if v)].append((sha, int(when)))
    frequency = collections.Counter(r["url"] for r in rows)
    exclusions = collections.Counter()
    cohort = []
    for r in rows:
        number = re.fullmatch(r"https://github\.com/djimit/djimitflo/pull/(\d+)", r["url"] or "")
        matches = commits[number[1]] if number else []
        if frequency[r["url"]] != 1 or len(matches) != 1:
            exclusions["unresolved_identity"] += 1
            continue
        sha, when = matches[0]
        if abs(when - timestamp(r["merged"])) > 60 or not r["prior_events"]:
            exclusions["timestamp_or_history"] += 1
            continue
        stats = [line.split("\t", 2)[:2] for line in git("diff", "--numstat", sha+"^1", sha).splitlines()]
        if any("-" in pair for pair in stats):
            exclusions["binary"] += 1
            continue
        large = sum(int(n) for pair in stats for n in pair) > 100
        cohort.append((when, timestamp(r["settled"]), large, bool(r["retries"]), 1-r["survived"]))
    cohort.sort()
    result = {"observations": len(rows), "excluded": dict(exclusions), "eligible": len(cohort), "verdict": "INCONCLUSIVE"}
    if len(cohort) < 2:
        return result
    cutoff = cohort[int(.7*len(cohort))][0]
    train = [r for r in cohort if r[0] < cutoff and r[1] < cutoff]
    holdout = [r for r in cohort if r[0] >= cutoff]
    for name, data in [("train", train), ("holdout", holdout)]:
        result[name] = {"n": len(data), "regressed": sum(r[-1] for r in data)}
    for name, width in [("source", 1), ("source_and_retry", 2)]:
        losses = []
        for r in holdout:
            ys = [t[-1] for t in train if t[2:2+width] == r[2:2+width]]
            estimate = (1+sum(ys))/(2+len(ys))
            losses.append((estimate-r[-1])**2)
        result[name+"_brier"] = statistics.mean(losses)
    if min(sum(r[-1] == outcome for r in data) for data in (train,holdout) for outcome in (0,1)) >= 10:
        result["verdict"] = "DESCRIPTIVE_PILOT_ONLY"
    return result


if __name__ == "__main__":
    with open(sys.argv[1]) as source:
        print(json.dumps(score(json.load(source)), indent=2))
