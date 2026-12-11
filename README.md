<img src="assets/icon.svg" width="64" height="64" alt="">

# flare-bench

Benchmark suite for Cloudflare Workers and the `cf` CLI, running on Workers, Durable Objects, Containers, Workflows, D1, R2, and KV.

It tracks two things:
1. **Agent evals** — how well coding agents build multi-primitive Cloudflare apps under concurrency, latency, and cost constraints.
2. **`cf` migration matrix** — whether `cf init` / `cf migrate` cleanly configures, builds, checks, and serves fresh framework scaffolds.

---

## Architecture

- **Control plane ([src/worker/index.ts](src/worker/index.ts))**: Hono Worker serving `/api/*`, the npm release watcher ([src/worker/release-watch.ts](src/worker/release-watch.ts)), cron triggers (`*/15 * * * *` release check and `0 4 * * *` daily sweep), the `env.LOADER` probe (`POST /api/dynamic-probe`), and static assets (`env.ASSETS`).
- **Release watch and retries**:
  - Polls npm `cf` dist-tags every 15 minutes, deduplicates in D1 (`cf_releases`) and KV (`cf:release:latest`), and starts `MigrationMatrixWorkflow` on new releases. Also exposes `POST /api/hooks/cf-release`, `POST /api/releases/check`, `GET /api/releases`, and [.github/workflows/cf-release-watch.yml](.github/workflows/cf-release-watch.yml).
  - Failing or partial targets automatically retry at least once in a fresh container (`--retries <n>`, default `1`), recording first-attempt status and flaky recoveries in D1 and R2.
- **Durable execution**:
  - `BenchmarkRunnerDO` ([src/worker/container-do.ts](src/worker/container-do.ts)): SQLite Durable Object running container tasks (`schedulingPolicy: "durable-object"`) and streaming WebSocket logs (`/api/ws/:runId`).
  - `EvalRunWorkflow` and `MigrationMatrixWorkflow` ([src/worker/workflows.ts](src/worker/workflows.ts)): Durable Workflows writing artifacts to R2 (`BENCH_ARTIFACTS`), metrics to D1 (`BENCH_DB`, [migrations/0001_init.sql](migrations/0001_init.sql)), and cached summaries to KV (`BENCH_CACHE`).
- **Container runner ([containers/runner/Dockerfile](containers/runner/Dockerfile))**: Debian Trixie + Node 24 image with `pnpm`, `cf@latest`, and `tsx` for Cloudflare Containers and local Docker runs.
- **Web UI ([src/web/](src/web/))**: React 19 + Vite dashboard with Overview, Evals, Migrations, and Run views.

---

## Agent evals

Defined in [packages/core/src/tasks.ts](packages/core/src/tasks.ts) and graded by [packages/eval-harness/](packages/eval-harness/). Each task is scored on **Correctness (45%, gated)**, **Speed (25%)**, **Resources in $/1M ops (20%)**, and **Architecture (10%)**:

| Task ID | Primitives Exercised | Verified Reference Score |
|---|---|---:|
| `edge-rate-ledger` | Worker + DO SQLite + Alarms + Queue + D1 + KV + R2 | **97.5 (S)** — 10/10 checks, p99 42.28ms, 575.4 RPS |
| `collab-crdt-engine` | Worker + DO SQLite WS Hibernation + Alarms + R2 + D1 FTS5 + Cache API | **100.0 (S)** — 9/9 checks, p99 3.51ms, 653.2 RPS |
| `durable-etl-pipeline` | Worker + `TransformStream` + Queue + Workflow + DO SQLite + R2 + D1 | **94.5 (S)** — 9/9 checks, p99 130.11ms, 605.5 RPS |
| `edge-cache-shield` | Worker + Cache API (`caches.default`) + DO SQLite Singleflight + R2 Range + KV | **94.4 (S)** — 9/9 checks, p99 57.68ms, 692.6 RPS |
| `sandboxed-plugin-mesh` | Worker + Dynamic Worker Loader (`env.LOADER`) + DO SQLite + R2 + Queue + D1 | **99.4 (S)** — 9/9 checks, p99 39.87ms, 427.9 RPS |

**Composite Reference Baseline:** `97.2` · Avg estimated cost `$1.9566 / 1M ops` (verified against live `workerd` via `cf build`, `cf deploy --prebuilt --dry-run`, `cf workers check --prebuilt`, and `cf dev`).

---

### Experiment matrix: harness × model × skills

An agent evaluation is a matrix over four axes — task × harness × model × skills — repeated for N trials ([packages/core/src/experiment.ts](packages/core/src/experiment.ts)). Each point is one agent session in one fresh container, so variants can be paired: "Cloudflare skills on vs off, same task, same harness, same model".

```bash
pnpm bench:matrix axes      # harnesses and skills variants
pnpm bench:matrix plan --tasks all --harnesses claude-code --models opus,sonnet --skills none,cloudflare --trials 3
pnpm bench:matrix report --in results.json --compare skills:none:cloudflare --compare model:claude-sonnet-5-5:claude-opus-5-5
```

Cells run trial-major with variant order shuffled per (trial, task) block, so an interrupted run stays balanced. Reports give every pass rate a Wilson interval, pass@1 / pass@k per task, agent cost per passing app, and paired comparisons with a bootstrap interval and exact sign test ([packages/core/src/experiment-report.ts](packages/core/src/experiment-report.ts)).

---

## `cf` migration matrix

Defined in [packages/core/src/frameworks.ts](packages/core/src/frameworks.ts) and run by [packages/migration-bench/](packages/migration-bench/) inside `flare-bench-runner` through a 7-stage pipeline:

1. `generate` — Scaffold with the latest upstream CLI (`@tanstack/cli`, `create-next-app`, `nuxi`, `create-astro`, `sv`, `create-react-router`, `create-solid`, `create-qwik`, `create-vue`, `@angular/cli`, `create-analog`, `create-vite`, `create-hono`, plus `wrangler-complex`)
2. `migrate` — `cf init .` or `cf migrate --force`
3. `audit` — Static checks for `cloudflare.config.ts`, adapter/plugin, `"type": "module"`, scripts, `.gitignore`, TODOs, and conflicting adapters
4. `build` — `cf build` and `.cloudflare/output/v1/config.json` check
5. `deploy_dry_run` — `cf deploy --prebuilt --dry-run`
6. `workers_check` — `cf workers check --prebuilt` startup CPU check (skipped for static-only builds)
7. `smoke_test` — `cf dev` boot and HTTP route checks

### Observed Docker Matrix Results (`cf@1.0.0-rc.9`)

- **Passed (10/14):** `tanstack-start`, `nextjs` (via `vinext`), `nuxt`, `astro`, `react-router`, `solid-start` (`--v2`), `vue`, `vite-react`, `hono-wrangler` (`create-hono`), `wrangler-complex` (`cf migrate --force`)
- **Failed — Unsupported in `cf@1.0.0-rc.9` (`framework_unsupported` / `detection_failed`, 4/14):** `sveltekit`, `qwik`, `angular`, `analog` (`cf does not support <Framework> projects yet`)

---

## Commands

```bash
# Install dependencies & typecheck across root + all workspace packages
pnpm install
pnpm typecheck

# Run unit tests + Cloudflare Workers runtime tests (@cloudflare/vitest-plugin)
pnpm test

# Local development & Cloudflare dry-run checks for flare-bench itself
pnpm dev
pnpm build
pnpm deploy:dry-run
pnpm check:startup

# Build the container runner image
pnpm docker:build

# Direction 1: Verify calibrated reference tasks or evaluate an agent
pnpm bench:eval list
pnpm bench:eval verify-reference --task all
pnpm bench:eval run --task all --provider anthropic --model <model-id>

# Direction 2: Run the containerized cf migration matrix (all 14 or subset; reruns failing frameworks >= 1x by default)
pnpm bench:migrate list
pnpm bench:migrate run --frameworks all --docker --concurrency 3 --retries 1

# Remote management & release check against deployed Worker
pnpm exec tsx packages/cli/src/index.ts remote check-release --url https://flare-bench.tk.gg
pnpm exec tsx packages/cli/src/index.ts remote status --url https://flare-bench.tk.gg

# Deploy flare-bench itself to Cloudflare (requires `cf auth login` or CLOUDFLARE_API_TOKEN)
pnpm deploy
```
