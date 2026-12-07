"""Commission the local Ollama embeddings backend with fixed public text only."""
import http.client
import json
import math
import statistics
import time


def request(method, path, body=None):
    connection = http.client.HTTPConnection("127.0.0.1", 11434, timeout=10)
    try:
        connection.request(method, path, body, {"Content-Type": "application/json"})
        response = connection.getresponse()
        if response.status != 200:
            raise ValueError(f"HTTP {response.status}")
        raw = response.read(1024 * 1024 + 1)
        if len(raw) > 1024 * 1024:
            raise ValueError("response too large")
        return json.loads(raw)
    finally:
        connection.close()


def main():
    model = "nomic-embed-text:latest"
    payload = json.dumps({"model": model, "input": "search_query: Locate the declaration of a function", "truncate": False})
    report = {"backend": "ollama-loopback", "model": model, "elapsed_ms": [], "status": "UNAVAILABLE",
              "median_subsequent_ms": None, "task_success": None, "energy_joules": None}
    try:
        installed = request("GET", "/api/tags")["models"]
        report["digest_observed_before"] = next(m["digest"] for m in installed if m["name"] == model)
        report["initially_resident"] = any(m["name"] == model for m in request("GET", "/api/ps")["models"])
        for _ in range(12):
            start = time.perf_counter()
            vectors = request("POST", "/api/embed", payload)["embeddings"]
            if len(vectors) != 1 or len(vectors[0]) != 768 or not all(type(v) in (float, int) and math.isfinite(v) for v in vectors[0]) or not any(vectors[0]):
                raise ValueError("invalid vector")
            report["elapsed_ms"].append(round(1000 * (time.perf_counter() - start), 3))
        report["median_subsequent_ms"] = statistics.median(report["elapsed_ms"][1:])
        installed = request("GET", "/api/tags")["models"]
        report["digest_observed_after"] = next(m["digest"] for m in installed if m["name"] == model)
        if report["digest_observed_before"] != report["digest_observed_after"]:
            raise ValueError("model tag changed")
        report["status"] = "VERIFIED"
    except (OSError, KeyError, TypeError, ValueError, StopIteration, http.client.HTTPException) as error:
        report["error_class"] = type(error).__name__
        if report["elapsed_ms"]:
            report["status"] = "PARTIAL"
    print(json.dumps(report, indent=2))
    return 0 if report["status"] == "VERIFIED" else 1


if __name__ == "__main__":
    raise SystemExit(main())
