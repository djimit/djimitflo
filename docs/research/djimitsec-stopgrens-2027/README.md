# DjimitSec stop-boundary model (DJIMIT-DEF-MODEL-2027-01 and -02)

Offline state models behind the article
[Het aanvalsoppervlak verkleinen in het agentic tijdperk](https://djimit.nl/blog/aanvalsoppervlak-verkleinen-agentic-tijdperk-doelarchitectuur-2027)
(djimit.nl, 23 December 2026). They answer one question: which mechanism guarantees which property at the moment an
agent's action takes effect, when authority can be revoked and tasks share a budget.

Nothing here touches a network, a credential or a production system. The scripts need Python 3.10 or newer and no
packages. Each run takes under a second.

## Contents

| Path | What it is |
|---|---|
| `experiment-01/source.py` | DJIMIT-DEF-MODEL-2027-01: three authorization variants (dispatch only, separate pre-commit check, atomic resource commit) |
| `experiment-01/results.json` | Its stored output |
| `experiment-02/djimitsec_mechanismemodel_v3.py` | DJIMIT-DEF-MODEL-2027-02: six mechanisms (R, V, F, I, C, A) in all 64 combinations, at four parameter points, with and without retries |
| `experiment-02/results_v3.json` | Its stored output, including 744 replayed counterexamples |
| `experiment-02/kruiscontrole_v3.py` | A second, differently structured implementation that recomputes states, transitions and verdicts |
| `SHA256SUMS` | Checksums of every file above |

## Reproduce

```bash
sha256sum -c SHA256SUMS

python3 -I experiment-01/source.py --output /tmp/r1.json
cmp /tmp/r1.json experiment-01/results.json

python3 -I experiment-02/djimitsec_mechanismemodel_v3.py --output /tmp/r2.json
cmp /tmp/r2.json experiment-02/results_v3.json

python3 -I experiment-02/kruiscontrole_v3.py experiment-02/results_v3.json
```

Both `cmp` calls print nothing when the output is byte-identical. The cross-check ends with
`cross-check passed for 48 variant/parameter combinations`. Last verified on 25 December 2026 with Python 3.13.

## What the models show

| Property at the moment of effect | Smallest sufficient mechanism |
|---|---|
| No effect after the stop decision | A only (atomic check at the resource) |
| No effect after the stop reached the resource | F (fencing on received revocation) |
| The target version is the mandated one | V (conditional write) |
| The shared budget is not exceeded | R and I together (reservation plus idempotency) |
| At most one effect per task | I |

- A separate re-check before execution (C) appears in no minimal sufficient set.
- R, V, F and I together give four of the five properties without an atomic coupling to the authorization service.
- Experiment 02 reproduces the state and transition counts of experiment 01 exactly (61/84, 99/132, 32/40).

## What they do not show

- That a concrete API or SaaS service offers any of these mechanisms.
- The duration of the window between a stop decision and its receipt at the resource. That has to be measured per
  integration.
- Anything about released or expired reservations, crashes of controller or resource, several resources, authorization
  caches with their own expiry, prompt injection or model behaviour. None of these is modelled.
- Probabilities. State counts are not likelihoods.

## Provenance

Experiment 01 was written by Dennis Landman (DjimIT). Experiment 02 and its cross-check were written with AI assistance
(Claude) in a single session on 23 December 2026. The two implementations of experiment 02 therefore share an author:
the cross-check is an internal consistency check, not an independent review. Independent replication is welcome.

Licensed under the repository's MIT license.
