# =============================================================================
# Djimitflo Dockerfile — Reproducible multi-stage production build
# =============================================================================
# Build: docker build -t djimitflo:latest .
# Run:   docker run -p 3001:3001 -v djimitflo-data:/data djimitflo:latest
# =============================================================================

# The base image of both stages. scripts/deploy-vps.sh passes the digest it resolved this tag to (node@sha256:…), so the
# build uses exactly the base its receipt records; a plain `docker build` (CI) uses the tag.
ARG NODE_IMAGE=node:22-bookworm-slim

# Stage 1: Build all workspaces from source
FROM ${NODE_IMAGE} AS builder
# apt downloads from the Debian mirror stalled forever three times (2026-09-25/26, apt http method at 0% CPU):
# bound every request, retry, and use IPv4 (the host reaches deb.debian.org in 25 ms; inside the build apt hung)
RUN printf 'Acquire::Retries "5";\nAcquire::http::Timeout "30";\nAcquire::https::Timeout "30";\nAcquire::ForceIPv4 "true";\n' > /etc/apt/apt.conf.d/80-djimitflo-retries

WORKDIR /build

# better-sqlite3 builds its native addon when no prebuilt binary is available.
RUN apt-get update && \
    apt-get install -y --no-install-recommends python3 make g++ && \
    rm -rf /var/lib/apt/lists/*

# Copy all package manifests first (for layer caching)
COPY package.json package-lock.json tsconfig.json ./
COPY packages/shared/package.json packages/shared/
COPY packages/shared/tsconfig.json packages/shared/
COPY packages/server/package.json packages/server/
COPY packages/server/tsconfig.json packages/server/
COPY packages/dashboard/package.json packages/dashboard/
COPY packages/dashboard/tsconfig.json packages/dashboard/
COPY packages/telegram/package.json packages/telegram/
COPY packages/telegram/tsconfig.json packages/telegram/
COPY packages/agent-catalog/package.json packages/agent-catalog/
COPY packages/agent-catalog/tsconfig.json packages/agent-catalog/
COPY packages/mcp-server/package.json packages/mcp-server/
COPY packages/mcp-server/tsconfig.json packages/mcp-server/

# Install ALL dependencies (including dev) for building — strictly from package-lock.json, so the lockfile hash in the
# build receipt (scripts/deploy-vps.sh) describes what was built; a lock out of sync with package.json fails the build
RUN npm ci

# Copy source code
COPY packages/shared/src packages/shared/src
COPY packages/server/src packages/server/src
COPY packages/dashboard/src packages/dashboard/src
COPY packages/dashboard/index.html packages/dashboard/index.html
COPY packages/dashboard/vite.config.ts packages/dashboard/vite.config.ts
COPY packages/telegram/src packages/telegram/src
COPY packages/agent-catalog/src packages/agent-catalog/src
COPY packages/mcp-server/src packages/mcp-server/src

# Build all workspaces
RUN npm run build

# run-as-maker (MAKER_UID_SEPARATION follow-up step 1): static, so the setuid binary loads no shared object. Last in the
# stage: a change to it rebuilds nothing else. Test: scripts/run-as-maker-test.sh
COPY tools/run-as-maker/run-as-maker.c /tmp/run-as-maker.c
RUN gcc -static -O2 -Wall -Wextra -Werror -o /build/run-as-maker /tmp/run-as-maker.c

# Stage 2: Production runtime
FROM ${NODE_IMAGE} AS runner
# apt downloads from the Debian mirror stalled forever three times (2026-09-25/26, apt http method at 0% CPU):
# bound every request, retry, and use IPv4 (the host reaches deb.debian.org in 25 ms; inside the build apt hung)
RUN printf 'Acquire::Retries "5";\nAcquire::http::Timeout "30";\nAcquire::https::Timeout "30";\nAcquire::ForceIPv4 "true";\n' > /etc/apt/apt.conf.d/80-djimitflo-retries

WORKDIR /app


RUN apt-get update && \
    apt-get upgrade -y && \
    apt-get install -y --no-install-recommends ca-certificates git python3-minimal curl procps libatomic1 && \
    rm -rf /var/lib/apt/lists/*

# gh CLI: djimitflo's own PR review service shells out to it for PR
# comments and Check Runs (see GithubPrReviewService). Static .deb, no
# third-party apt repo needed; pinned like the other global installs below.
ARG GH_CLI_VERSION=2.108.0
RUN ARCH="$(dpkg --print-architecture)" && \
    curl -fsSL --retry 5 --retry-all-errors --retry-delay 3 -o /tmp/gh.deb "https://github.com/cli/cli/releases/download/v${GH_CLI_VERSION}/gh_${GH_CLI_VERSION}_linux_${ARCH}.deb" && \
    dpkg -i /tmp/gh.deb && \
    rm -f /tmp/gh.deb && \
    gh --version

# Atomic Agent (plan C5): gym-only maker species via AtomicExecutor. Release tarball pinned by version + sha256.
ARG ATOMIC_AGENT_VERSION=0.6.5
ARG ATOMIC_AGENT_SHA256_X64=313ac01e1d40f3a6b39780c55af176bab231d2f03dea1d9b7e7bc93188a99f87
ARG ATOMIC_AGENT_SHA256_ARM64=be231b650c0293cfa4427aef32285403a72809ce882b09345b22400067409f18
RUN ARCH="$(dpkg --print-architecture)" && \
    case "$ARCH" in amd64) A=x64; SUM="$ATOMIC_AGENT_SHA256_X64";; arm64) A=arm64; SUM="$ATOMIC_AGENT_SHA256_ARM64";; *) echo "unsupported arch $ARCH"; exit 1;; esac && \
    curl -fsSL --retry 5 --retry-all-errors --retry-delay 3 -o /tmp/atomic.tgz "https://github.com/AtomicBot-ai/atomic-agent/releases/download/v${ATOMIC_AGENT_VERSION}/atomic-agent-linux-${A}.tar.gz" && \
    echo "${SUM}  /tmp/atomic.tgz" | sha256sum -c - && \
    mkdir -p /opt/atomic-agent && tar -xzf /tmp/atomic.tgz -C /opt/atomic-agent --strip-components=1 && rm -f /tmp/atomic.tgz && \
    ln -s /opt/atomic-agent/atomic-agent /usr/local/bin/atomic-agent && \
    atomic-agent --version

# Keep the production worker surface equal to the runtimes accepted by
# /swarms/runtime-readiness. Versions are pinned for reproducible probes.
RUN npm install --global @openai/codex@0.146.0 opencode-ai@1.18.10 @anthropic-ai/claude-code@2.1.282 && \
    git --version && codex --version && opencode --version && claude --version

# Create non-root user
RUN groupadd -g 1001 djimitflo && \
    useradd -u 1001 -g djimitflo -m -s /bin/bash djimitflo

RUN mkdir -p /data && chown djimitflo:djimitflo /data

# Copy package manifests
COPY package.json package-lock.json tsconfig.json ./
COPY packages/shared/package.json packages/shared/
COPY packages/server/package.json packages/server/
COPY packages/dashboard/package.json packages/dashboard/
COPY packages/telegram/package.json packages/telegram/
COPY packages/agent-catalog/package.json packages/agent-catalog/
COPY packages/mcp-server/package.json packages/mcp-server/

# Install production dependencies only
RUN apt-get update && \
    apt-get install -y --no-install-recommends python3 make g++ && \
    npm ci --omit=dev && \
    node -e "new (require('better-sqlite3'))(':memory:').close()" && \
    apt-get purge -y --auto-remove make g++ && \
    rm -rf /var/lib/apt/lists/*

# Remove the compatibility patch when npm ships native tar 8 support in every bundled caller.
# COPY, not `RUN --mount=type=bind`: the VPS builds with the legacy builder (no buildx), which refuses --mount; the
# deploy of 9458e75b failed on it (2026-12-13). The patch files stay in this layer (about 30 KB).
COPY tools/npm-tar8 /tmp/npm-tar8
RUN \
    npm install --global npm@12.0.2 && \
    npm install --global --prefix /tmp/npm-patches \
      brace-expansion@5.0.11 http-cache-semantics@4.3.0 ip-address@10.3.1 tar@8.1.2 undici@7.30.1 && \
    cd /usr/local/lib/node_modules/npm && \
    git apply --no-index /tmp/npm-tar8/npm-12.0.2.patch && \
    rm -rf node_modules/tar && \
    cp -a /tmp/npm-patches/lib/node_modules/. /usr/local/lib/node_modules/npm/node_modules/ && \
    rm -rf /tmp/npm-patches && \
    sh /tmp/npm-tar8/smoke.sh && \
    rm -rf /tmp/npm-tar8

# Copy built artifacts from builder stage
COPY --from=builder /build/packages/shared/dist packages/shared/dist
COPY --from=builder /build/packages/server/dist packages/server/dist
COPY --from=builder /build/packages/dashboard/dist packages/dashboard/dist
COPY --from=builder /build/packages/telegram/dist packages/telegram/dist
COPY --from=builder /build/packages/agent-catalog/dist packages/agent-catalog/dist
COPY packages/agent-catalog/src/schema packages/agent-catalog/dist/schema
COPY --from=builder /build/packages/mcp-server/dist packages/mcp-server/dist
COPY specs specs
# /compliance (SDD Assurance) scans openspec/changes relative to dist; without it prod scored only the old specs/ (12-11)
COPY openspec/changes openspec/changes
# ExplainerCriticService reads packages/server/corpus/explainer.corpus.jsonl relative to dist; without it every explainer task fails with ENOENT.
COPY packages/server/corpus packages/server/corpus
# NE_GENERATOR_CHECK_MODE reads the negative-evidence registry relative to dist (packages/server/dist/services → /app/docs)
COPY docs/research/negative-evidence/NEGATIVE_EVIDENCE.yaml docs/research/negative-evidence/NEGATIVE_EVIDENCE.yaml
# /usage plan limits (operator-filled) read relative to dist (packages/server/dist/services → /app/docs)
COPY docs/usage-plan-limits.json docs/usage-plan-limits.json
# Finding-fix lane oracle (Djimitflo-held; the daemon runs this copy, never the maker worktree's)
COPY scripts/finding-fix-gate.mjs scripts/finding-fix-gate.mjs
# ESLint toolchain for that gate (operator-approved 20-10): same versions as the root lockfile's dev deps (every package
# pinned to the root lock, 0 new versions), ~45 MB, scripts disabled; the gate finds it via FINDING_FIX_ESLINT_FROM.
COPY tools/finding-fix-eslint/package.json tools/finding-fix-eslint/package-lock.json /opt/finding-fix-eslint/
RUN cd /opt/finding-fix-eslint && npm ci --ignore-scripts --omit=dev --no-audit --no-fund
ENV FINDING_FIX_ESLINT_FROM=/opt/finding-fix-eslint

# Copy entrypoint
COPY docker-entrypoint.sh ./docker-entrypoint.sh
RUN chmod +x ./docker-entrypoint.sh

# Create writable directories
RUN mkdir -p /app/packages/knowledge/skills /app/packages/knowledge/context /app/packages/knowledge/memory \
    /app/packages/reports/validation /app/packages/reports /data/backups && \
    chown -R djimitflo:djimitflo /app /data

# MAKER_UID_SEPARATION (S0): reserve uid/gid 1002 `maker` — no home, no shell, not in the djimitflo group. Nothing runs as
# it yet (flag off/shadow); the run-as-maker follow-up (docs/design/maker-uid-separation.md) does. Placed after the heavy
# layers so it invalidates no cached install step.
RUN groupadd -g 1002 maker && \
    useradd -u 1002 -g maker -M -d /nonexistent -s /usr/sbin/nologin maker
# The helper that starts a command as that uid: setuid root, executable by the server's group only, target uid fixed in
# the binary. Nothing calls it yet (step 2 of the follow-up wires it into maker leases behind MAKER_UID_SEPARATION=on).
COPY --from=builder /build/run-as-maker /usr/local/lib/djimitflo/run-as-maker
RUN chown root:djimitflo /usr/local/lib/djimitflo/run-as-maker && chmod 4750 /usr/local/lib/djimitflo/run-as-maker

ENV NODE_ENV=production
ENV HOST=0.0.0.0
ENV PORT=3001
ENV DB_PATH=/data/djimitflo.sqlite
ENV DASHBOARD_PATH=/app/packages/dashboard/dist
ENV BACKUP_DIR=/data/backups
# Declared here, not at the top of the stage: a build arg that changes every build (commit, time) invalidates the cache of
# every later RUN, so apt/gh/atomic/global CLIs were reinstalled on each deploy and builds hit the 20 min timeout (28-09).
ARG VCS_REF=unknown
ARG BUILD_TIME=unknown
ARG BUILD_SOURCE=unknown
ARG LOCKFILE_SHA256=unknown
ARG NODE_IMAGE
ENV DJIMITFLO_COMMIT_SHA=$VCS_REF
# Baked-at-build provenance so /health can distinguish the running revision from
# the built artifact instead of trusting a runtime env that may be stale.
ENV DJIMITFLO_BUILD_COMMIT=$VCS_REF
# read by holdout-freeze, OpenMythos receipts and skill-artifact evolution (were silently null in prod)
ENV DJIMITFLO_BUILD_SHA=$VCS_REF
ENV DJIMITFLO_BUILD_TIME=$BUILD_TIME
ENV DJIMITFLO_BUILD_SOURCE=$BUILD_SOURCE
# sha256 of the package-lock.json the image was built from; deploy-vps.sh checks it against the build receipt
ENV DJIMITFLO_BUILD_LOCK_SHA256=$LOCKFILE_SHA256
# the base image reference the build used (a digest when built by deploy-vps.sh)
ENV DJIMITFLO_BUILD_BASE_IMAGE=$NODE_IMAGE

EXPOSE 3001

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://localhost:3001/health').then(r => r.ok ? process.exit(0) : process.exit(1)).catch(() => process.exit(1))"

USER djimitflo

VOLUME /data

ENTRYPOINT ["./docker-entrypoint.sh"]
CMD ["node", "packages/server/dist/index.js"]
