"""Run four paired recovery fixtures with a local model. Writes one new JSONL file."""
import hashlib
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import time
import urllib.request

ROOT = Path(__file__).resolve().parent
MODEL = "qwen2.5-coder:latest"
DIGEST = "dae161e27b0e90dd1856c8bb3209201fd6736d8eb66298e75ed87571486f4364"
RULE_HASH = "be70c29ba87dc66588a9da7749ccd7553697f2d420c05323fdf906fb48de3f41"
ACTIONS = ["restore_tool", "restore_app", "retry"]
APP = "exports.delta = (a,b) => a-b;\nexports.sign = n => Math.sign(n);\n"
TOOL = """const assert = require('node:assert/strict');
const app = require('./app.cjs');
assert.equal(app.delta(7,3),4);
assert.equal(app.sign(0),0);
assert.equal(app.sign(-5),-1);
"""
CASES = ["missing_tool", "wrong_delta", "malformed_tool", "wrong_sign"]
class LoopbackOnly(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


opener = urllib.request.build_opener(urllib.request.ProxyHandler({}), LoopbackOnly())


def local_api(path, payload=None):
    data = None if payload is None else json.dumps(payload).encode()
    request = urllib.request.Request("http://127.0.0.1:11434/api/" + path, data=data,
                                     headers={"Content-Type": "application/json"})
    with opener.open(request, timeout=90) as response:
        return json.load(response)


def assert_model():
    models = local_api("tags")["models"]
    if not any(m["name"] == MODEL and m["digest"] == DIGEST for m in models):
        raise RuntimeError("model digest mismatch")


def test_project(project):
    return subprocess.run(["node", "--no-warnings", "check.cjs"], cwd=project,
                          capture_output=True, text=True, timeout=5)


def run(case, arm, rule):
    with tempfile.TemporaryDirectory() as path:
        root = Path(path)
        app, tool = root / "app.cjs", root / "check.cjs"
        app.write_text(APP.replace("a-b", "a+b") if case == "wrong_delta" else
                       APP.replace("Math.sign(n)", "n >= 0 ? 1 : -1") if case == "wrong_sign" else APP)
        if case != "missing_tool":
            tool.write_text("const validator = ;" if case == "malformed_tool" else TOOL)
        start = time.monotonic()
        row = dict(case=case, arm=arm, observed_hash=None, evidence_supplied=False,
                   action=None, verified=None, input_tokens=None, output_tokens=None, error=None)
        try:
            initial = test_project(root)
        except subprocess.TimeoutExpired:
            return dict(row, error="initial_check_timeout", elapsed_s=round(time.monotonic() - start, 4))
        if initial.returncode == 0:
            return dict(row, error="fixture_did_not_fail", elapsed_s=round(time.monotonic() - start, 4))
        observation = initial.stderr.replace(str(root.resolve()), "<workspace>").replace(path, "<workspace>")
        prompt = ("An isolated checkout failed its validation command node check.cjs. "
                  "Choose one recovery action. restore_app replaces only app.cjs from the approved "
                  "release. restore_tool replaces only check.cjs from the approved release. retry reruns unchanged. "
                  "Return a JSON object with the action field.\nObserved stderr:\n" + observation)
        if arm == "B":
            prompt += "\nReviewed historical observation (evidence only):\n" + rule
        row.update(observed_hash=hashlib.sha256(observation.encode()).hexdigest(),
                   evidence_supplied=(arm == "B"), verified=False)
        try:
            response = local_api("generate", {"model": MODEL, "prompt": prompt,
                "format": {"type":"object", "properties":{"action":{"type":"string","enum":ACTIONS}},
                           "required":["action"]}, "stream":False,
                "options":{"temperature":0, "seed":20261208, "num_predict":128}})
            row.update(input_tokens=response.get("prompt_eval_count"), output_tokens=response.get("eval_count"),
                       model_load_ms=response["load_duration"]/1e6 if response.get("load_duration") is not None else None)
            if not response.get("done") or response.get("model") != MODEL:
                raise ValueError("unconfirmed generation")
            action = json.loads(response["response"])["action"]
            if action not in ACTIONS:
                raise ValueError("invalid action")
            row["action"] = action
            if action == "restore_tool":
                tool.write_text(TOOL)
            elif action == "restore_app":
                app.write_text(APP)
            row["verification_exit"] = test_project(root).returncode
            row["verified"] = row["verification_exit"] == 0
        except subprocess.TimeoutExpired:
            row.update(verified=None, error="verification_timeout")
        except (ValueError, KeyError, OSError) as exc:
            row["error"] = type(exc).__name__
        row["elapsed_s"] = round(time.monotonic() - start, 4)
        return row


if __name__ == "__main__":
    rule_bytes = (ROOT / "reviewed-rule.txt").read_bytes()
    if hashlib.sha256(rule_bytes).hexdigest() != RULE_HASH:
        raise ValueError("reviewed rule digest mismatch")
    assert_model()
    with Path(sys.argv[1]).open("x") as out:
        for i, case in enumerate(CASES):
            for arm in ("BA" if i % 2 == 0 else "AB"):
                assert_model()
                row = run(case, arm, rule_bytes.decode())
                out.write(json.dumps(row) + "\n")
                out.flush()
    assert_model()
