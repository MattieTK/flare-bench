FROM node:24-trixie-slim

ENV DEBIAN_FRONTEND=noninteractive
ENV CI=true
ENV NO_COLOR=1
ENV FORCE_COLOR=0

RUN apt-get update && apt-get install -y --no-install-recommends \
    git \
    curl \
    ca-certificates \
    python3 \
    make \
    g++ \
    jq \
    procps \
    bash \
    hugo \
  && rm -rf /var/lib/apt/lists/*

RUN npm install -g pnpm@10 cf@latest tsx@latest

WORKDIR /opt/flare-bench

COPY package.json pnpm-workspace.yaml tsconfig.base.json ./
COPY packages/core ./packages/core
COPY packages/migration-bench ./packages/migration-bench
COPY packages/eval-harness ./packages/eval-harness
COPY containers/runner/scripts ./scripts

RUN pnpm install --filter @flare-bench/core --filter @flare-bench/migration-bench --filter @flare-bench/eval-harness --no-frozen-lockfile

RUN git config --global user.email "bench@flare-bench.dev" && \
    git config --global user.name "flare-bench" && \
    git config --global init.defaultBranch main

ENTRYPOINT []
CMD ["sleep", "infinity"]
