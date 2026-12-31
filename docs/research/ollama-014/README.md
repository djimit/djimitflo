# OLLAMA-014 | Worker failure isolation

Decision: keep structural incident codes and independent completion checks. Hold production integration. This is an offline lab with fixed children, no executor adapter, no flags, no production data and no rollout. Removal consists of dropping this directory.

## Evidence

On a Linux workstation (systemd 255, Python 3.12.3, cgroup v2), all three forced memory failures reported oom-kill. The parent recorded all 15 results and a new verified control immediately after each OOM. No transient probe units remained. An unattributed SIGKILL returned signal each time. Peak readings were inconsistent even for identical injections. Never infer OOM from peak or exit code alone. This demonstrates separation from the test parent only. Real OpenCode, Docker, concurrent workers, descendant cleanup, recovery of leases and the production server were outside this test.

Each route received exactly result, exit and verified. These are five simple distinct cases repeated three times. Labels reflect fixed injected faults, with a bare signal intentionally assigned unknown. The parser maps explicit supervisor codes directly, a deliberately favorable task. The local model was the pinned Qwen coder in compare.py on macOS, Ollama 0.40.26, Python 3.15.2. The specialist used the same weights and additional instructions. No external API. Local missed all application errors. Specialist attributed all bare signals to application errors.

| Route | Correct | Reported inference tokens per correct diagnosis | Route ms per correct diagnosis |
| --- | ---: | ---: | ---: |
| Rule | 15/15 | 0 | 0.0046 |
| Local | 12/15 | 95 | 561.73 |
| Specialist | 12/15 | 128.25 | 351.83 |

Shared collection took 3748.19 ms in total. First model call includes loading if needed. Model ordering alternated, cache and load are confounded. Tiny parser timings include timer overhead. Repeated inputs are dependent. No inference about general capability, savings per real task or model ranking.

## Reproduce

From this directory, check the frozen plan and run offline unit tests. Use only a disposable Linux workstation for fault injection. The probe creates 15 transient user units and deliberately triggers three cgroup OOMs, not host-wide pressure. It checks limits before allocating. No persistent installation. Without --apply the commands preview only. Use a disposable copy to replace the bundled evidence.

```sh
shasum -c protocol.sha256
python3 -B -m unittest test_offline
python3 -I probe.py --apply > fresh.jsonl && mv fresh.jsonl observations.jsonl
# On the machine with the pinned local Ollama model and copied observations
python3 -B compare.py --apply > fresh.json
```

coverage.sql is a separate read-only diagnostic for an authorized snapshot. Bind :start inclusive and :end exclusive in UTC. Count each OpenCode lease once including unsuccessful attempts. Do not add mirrored model-call rows. Missing or invalid totals suppress the window ratio. Group counts of linked proposals overlap. This measures a lease creation cohort linked to current status, not independent verification at attempt time. It excludes other runtimes, orphan leases and synthetic runs. No financial or energy estimate. No new runtime consumer.
