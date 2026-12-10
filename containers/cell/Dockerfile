# The cell image: one container of this runs one benchmark cell.
#
# Build it with `flare-bench matrix image --build`, not `docker build` by hand.
# That assembles the context (the harness packages, this directory and a
# generated deps-manifest.json), passes the pinned versions below as build
# arguments, and tags the image with a digest of everything in it.
#
# Layout, and why:
#   /opt/flare-bench   the harness: graders, reference solutions, install cache.
#                      The directory is 0700 root, so nothing under it can be
#                      reached by an agent session whatever its own mode.
#   /host              where the host's plan and export directory are mounted.
#                      Root only.
#   /work              the cell's scratch work root.
#   /skills-cache      the host's pinned skills checkout, read-only, for the agent.
#   user `agent`       what agent sessions run as: no capabilities, no sudo.

ARG NODE_TAG
FROM node:${NODE_TAG}

ARG NODE_TAG
ARG TSX_VERSION
ARG HARNESS_PACKAGES

ENV DEBIAN_FRONTEND=noninteractive \
    CI=true \
    NO_COLOR=1 \
    FORCE_COLOR=0 \
    CF_SEND_TELEMETRY=false \
    WRANGLER_SEND_METRICS=false \
    DO_NOT_TRACK=1

# What an agent may reasonably reach for on a developer machine. No compiler:
# every task dependency ships prebuilt, and the brief forbids adding packages.
# util-linux provides setpriv, which starts the session as `agent`.
# iptables is for the runner: with an egress allowlist it leaves `agent`
# nothing but loopback. The session cannot use it (no capabilities).
RUN apt-get update && apt-get install -y --no-install-recommends \
    bash \
    ca-certificates \
    curl \
    git \
    iptables \
    jq \
    procps \
    python3-minimal \
    ripgrep \
    util-linux \
  && rm -rf /var/lib/apt/lists/*

# Pinned toolchain and harness CLIs. No defaults: an unpinned image is a bug.
RUN test -n "${NODE_TAG}" && test -n "${TSX_VERSION}" && test -n "${HARNESS_PACKAGES}" \
  && npm install --global --no-audit --no-fund "tsx@${TSX_VERSION}" ${HARNESS_PACKAGES} \
  && npm cache clean --force

RUN useradd --create-home --shell /bin/bash --uid 1001 agent \
  && install -d -m 0700 /host /opt/flare-bench \
  && install -d -m 0755 /work /skills-cache \
  && git config --system init.defaultBranch main

WORKDIR /opt/flare-bench

# Task dependencies, installed once into the runner's cache. Kept above the
# source layer so that editing a grader does not reinstall them.
COPY containers/cell/warm-deps.mjs containers/cell/deps-manifest.json containers/cell/
RUN node containers/cell/warm-deps.mjs containers/cell/deps-manifest.json \
      .flare-bench-work/task-deps-cache \
  && npm cache clean --force

# The harness. Its packages import only Node built-ins and each other, so
# there is nothing to install: linking them by name is the whole dependency
# step. pnpm-workspace.yaml marks the repository root for the runner.
COPY pnpm-workspace.yaml tsconfig.base.json ./
COPY packages ./packages
COPY containers/cell/flare-bench /usr/local/bin/flare-bench
RUN mkdir -p node_modules/@flare-bench \
  && for p in core eval-harness migration-bench cli; do \
       ln -s "../../packages/$p" "node_modules/@flare-bench/$p"; \
     done \
  && chmod 0755 /usr/local/bin/flare-bench \
  && chmod 0700 /opt/flare-bench /host

LABEL org.opencontainers.image.title="flare-bench cell" \
      flare-bench.node="${NODE_TAG}" \
      flare-bench.tsx="${TSX_VERSION}" \
      flare-bench.harnesses="${HARNESS_PACKAGES}"

ENTRYPOINT []
CMD ["flare-bench", "--help"]
