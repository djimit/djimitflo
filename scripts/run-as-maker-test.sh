#!/usr/bin/env bash
# run-as-maker-test.sh — build tools/run-as-maker/run-as-maker.c in a throwaway container and check what the design
# (docs/design/maker-uid-separation.md, follow-up step 1) promises. Touches no djimitflo image and no data.
#   bash scripts/run-as-maker-test.sh [base_image]     (needs docker; exit 0 = every check passed)
set -euo pipefail
cd "$(dirname "$0")/.."
IMAGE="${1:-node:22-bookworm-slim}"
docker run --rm --network none -v "$PWD/tools/run-as-maker:/src:ro" -v "$PWD/scripts/run-as-maker-checks.sh:/checks.sh:ro" \
  --entrypoint bash "$(docker build -q - <<DOCKERFILE
FROM $IMAGE
RUN apt-get update -qq && apt-get install -y -qq --no-install-recommends gcc libc6-dev procps >/dev/null
DOCKERFILE
)" /checks.sh
