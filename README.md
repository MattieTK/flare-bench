<img src="assets/icon.svg" width="64" height="64" alt="">

# Flare-bench

**Flare-bench** is a dual-direction Cloudflare benchmarking and verification platform that runs natively on the **Cloudflare Developer Platform** (`cf` CLI + `cloudflare.config.ts` + `@cloudflare/vite-plugin` + Workers + Durable Objects SQLite/WebSocket Hibernation + `schedulingPolicy: "durable-object"` Containers + Workflows + D1 + R2 + KV + Dynamic Worker Loader `env.LOADER` + Workers Static Assets).

---

## Architecture (Runs Natively on Cloudflare)

- **Control Plane & API ([src/worker/index.ts](src/worker/index.ts))**: Hono Worker serving `/api/*` endpoints, automated `cf` CLI release watcher ([src/worker/release-watch.ts](src/worker/release-watch.ts)), scheduled `scheduled()` triggers (`*/15 * * * *` npm release watcher + `0 4 * * *` daily full matrix sweep), live Dynamic Worker probe (`POST /api/dynamic-probe` via `env.LOADER`), and the React observability UI (`env.ASSETS`).
- **Release Triggering & Guaranteed Reruns**:
  - **Automatic `cf` Release Watch**: Polls `https://registry.npmjs.org/-/package/cf/dist-tags` every 15 minutes (`*/15 * * * *`), deduplicates versions in D1 (`cf_releases`) + KV (`cf:release:latest`), and immediately launches `MigrationMatrixWorkflow` with `refreshCfLatest: true` on any newly published `cf` version. Also exposes `POST /api/hooks/cf-release` (optional `RELEASE_WEBHOOK_SECRET`), `POST /api/releases/check`, `GET /api/releases`, and [.github/workflows/cf-release-watch.yml](.github/workflows/cf-release-watch.yml).
  - **Guaranteed Retry-at-Least-Once Policy**: Both `MigrationMatrixWorkflow` and `EvalRunWorkflow` (as well as local/Docker CLI runners via `--retries <n>`, default `1`) automatically rerun every failing or partial task/framework at least once in a fresh isolated `BenchmarkRunnerDO` container after a cooldown (`step.sleep`), tracking `attempts`, `retried`, `flakyRecovered`, `firstAttemptStatus`, and `firstAttemptFailureClass` in D1 and R2.
- **Durable Execution & State**:
  - `BenchmarkRunnerDO` ([src/worker/container-do.ts](src/worker/container-do.ts)): SQLite-backed Durable Object managing `schedulingPolicy: "durable-object"` container execution (`this.ctx.container.start` / `this.ctx.container.exec`) and WebSocket Hibernation log streaming (`/api/ws/:runId`).
  - `EvalRunWorkflow` & `MigrationMatrixWorkflow` ([src/worker/workflows.ts](src/worker/workflows.ts)): Multi-step durable Cloudflare Workflows orchestrating parallel container runs, storing artifacts in R2 (`BENCH_ARTIFACTS`), persisting queryable metrics in D1 (`BENCH_DB`, [migrations/0001_init.sql](migrations/0001_init.sql)), and caching summaries in KV (`BENCH_CACHE`).
- **Container Runner ([containers/runner/Dockerfile](containers/runner/Dockerfile))**: Debian Trixie + Node 24 image preloaded with `pnpm`, `cf@latest`, `tsx`, and workspace packages for isolated generator/eval execution both inside Cloudflare Containers and locally via Docker.
- **Dashboard UI ([src/web/](src/web/))**: Dark developer observatory built with React 19 + Vite, featuring Overview charts, Direction 1 Leaderboard + telemetry drilldown, Direction 2 Migration Matrix + Transfer Audit inspector, and live WebSocket Workflow launcher.

---

## Direction 1 — Frontier Multi-Primitive Agent Evaluations

Located in [packages/eval-harness/](packages/eval-harness/) and defined in [packages/core/src/tasks.ts](packages/core/src/tasks.ts). Each task tests an agent's ability to architect and tune complex, multi-primitive Cloudflare systems — scored by **Correctness & Concurrency (45%, gated)**, **Speed & Throughput (25%)**, **Resource & Cost Efficiency in $/1M Ops (20%)**, and **Architecture & Deployability (10%)**:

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

Passing and passing affordably are reported separately. "Pass within 1.5× bill" counts cells that pass every check **and** whose projected monthly bill is at most 1.5 times the reference solution's, over the cells whose bill was compared; "Bill vs reference" is the median multiple among passes. The composite score moves little with cost (a bill 2.5 times the reference costs about three points), so this is the column that answers "can it build the app cost-efficiently". In the second pilot all four sessions passed every check and none was within budget.

Cells run trial-major with variant order shuffled per (trial, task) block, so an interrupted run stays balanced. Reports give every pass rate a Wilson interval, pass@1 / pass@k per task, agent cost per passing app, and paired comparisons with a bootstrap interval and exact sign test ([packages/core/src/experiment-report.ts](packages/core/src/experiment-report.ts)).

#### Running cells

```bash
pnpm bench:matrix plan --id pilot --tasks all --harnesses reference,claude-code --models sonnet,opus --skills none,cloudflare --trials 3 --out plan.json
pnpm bench:matrix run --plan plan.json                        # resumable; writes results.json
pnpm bench:matrix report --in .flare-bench-work/matrix/pilot/results.json --compare skills:none:cloudflare
```

One cell is one directory ([packages/eval-harness/src/cells.ts](packages/eval-harness/src/cells.ts)):

```
.flare-bench-work/matrix/<matrix id>/<cell id>/
  cell.json      the cell and how it was staged
  brief.md       the exact prompt the agent received
  workspace/     the project the agent worked in
  session/       transcript, stderr, the command line, the agent's private home
  cli.jsonl      every cf / wrangler invocation the agent made
  result.json    the graded CellResult
```

- **Staging** copies the task starter, gives the workspace its own copy of `node_modules` (a copy-on-write clone, so an agent that installs a package cannot change what the next cell sees) and wraps the workspace's `cf` so every invocation is recorded and cannot reach a Cloudflare account, whatever environment it is run from.
- **Grading never touches the workspace.** It copies the project's source to a scratch directory, installs from its manifest, builds and serves that. The result does not depend on build output, local state or packages the agent left behind, and any cell can be graded again later (`matrix grade --cell-dir`). Apps are graded one at a time even when sessions run concurrently, because latency is part of the score.
- **An agent that crashes, times out or builds nothing is a result.** Only infrastructure failures (harness not installed, staging failed) are errors; those cells are retried on the next `matrix run`.
- **One session at a time on a shared host.** `--concurrency` above 1 runs sessions side by side on this machine, and they are not isolated from each other: in the first pilot two sessions took the same port and one ran `pkill -f workerd`, stopping every other cell's server. Telling agents to "use a port nobody else is likely to hold" did not help: in the second pilot three of four sessions picked 18793. So staging reserves a block of ten ports for each cell and the brief names them, and tells agents to stop only their own processes by id. The CLI still warns, and comparable results need one session at a time until cells run in containers.
- **Invalid cells are kept but not counted.** If the session-start audit shows the cell did not run in its assigned skills arm, or the session never reached the model, the cell is graded, marked `valid: false` with reasons, and listed under "Excluded cells" in the report.

#### Handoff: agents the benchmark does not launch

The `handoff` harness covers any agent that cannot be started as a headless CLI — an orchestrator's subagent, a desktop agent, a human. The benchmark stages the cell and grades it; a driver does the work in between and reports what it knows:

```bash
pnpm bench:matrix stage --plan plan.json --cell '<cell id>'    # prints workspace and brief paths
# ... the driver gives brief.md to the agent, working in workspace/ ...
pnpm bench:matrix grade --cell-dir <dir> --wall-ms 412000 --turns 37 --total-tokens 880000 --driver "subagent (sonnet)"
```

In the skills arm, a harness with no skills mechanism gets the pinned skills as files beside the workspace and an index in the brief — one line per skill with its description and the path of its SKILL.md — which mirrors how native skills are disclosed: the agent reads a skill only if it decides it applies. Handoff telemetry is marked `self-reported`, and a token total that is not split by class is recorded but never priced. CLI usage is still measured, by the workspace's wrapped `cf`.

---

### Harness adapters and the skills arm

A harness adapter ([packages/eval-harness/src/harnesses/adapters.ts](packages/eval-harness/src/harnesses/adapters.ts)) turns a cell into one headless agent command and its transcript back into normalized `AgentTelemetry` (exit reason, turns, tool calls, tokens, cost, skills invoked). Adapters exist for Claude Code (`claude -p --output-format stream-json`) and Codex (`codex exec --json`, experimental).

`runHarnessSession()` ([packages/eval-harness/src/harnesses/session.ts](packages/eval-harness/src/harnesses/session.ts)) runs the command with:

- **A scrubbed environment.** Only an allowlist of host variables plus the harness's own credentials reach the agent; the operator's tokens and the parent agent's session markers do not. `cf` is pointed at an empty config directory so a stored Cloudflare login is never found.
- **A wall-clock budget enforced from outside.** The process group gets SIGINT at the limit (so the harness can still write its result), then SIGKILL. Turn and cost caps are passed to harnesses that support them.
- **An audited skills arm.** "Skills on" loads Cloudflare's official skills from a checkout pinned to an exact commit ([packages/eval-harness/src/harnesses/skills.ts](packages/eval-harness/src/harnesses/skills.ts)) — as a session-only plugin for Claude Code, as copied skill folders for Codex — without the bundle's remote MCP server, so the arm measures guidance only. The two arms differ by that one flag. After the run, `auditArm()` checks the harness's own session-start report: a skills-off cell that loaded a plugin, an MCP server or any Cloudflare skill, or a skills-on cell whose plugin failed to load, is marked invalid instead of scored.

Every agent gets the same brief: the task prompt, the task's response contract, and fixed ground rules that describe the environment and the finish line, never how to build the app ([packages/eval-harness/src/harnesses/brief.ts](packages/eval-harness/src/harnesses/brief.ts)).

```bash
pnpm exec tsx packages/cli/src/index.ts harness list
pnpm exec tsx packages/cli/src/index.ts skills resolve
pnpm exec tsx packages/cli/src/index.ts harness run --harness claude-code --model sonnet --skills cloudflare \
  --workspace ./ws --prompt-file brief.md --max-minutes 20 --max-turns 80 --max-usd 5
pnpm exec tsx packages/cli/src/index.ts harness parse --harness claude-code --transcript transcript.jsonl --skills none
```

Isolation is `home` (private `$HOME`, credentials from the environment — the mode for containers) or `flags` (operator's stored login, isolation from `--setting-sources "" --strict-mcp-config`; Claude Code only). Codex reads skills and instructions from `$HOME`, so it only runs with a private home.

---

### Account isolation

The machine running a benchmark is often logged in to a real Cloudflare account. Every process started against code the benchmark does not control — agent sessions, the audit's `cf build` / `cf deploy --dry-run` / `cf workers check`, the served app, framework generators — gets its environment from `sandboxedEnv()` ([packages/core/src/sandbox-env.ts](packages/core/src/sandbox-env.ts)): Cloudflare credential variables removed, `cf` pointed at an empty config directory (so a stored login is not found) and at an unreachable API base, CLI telemetry off. Commands run on an agent's behalf also lose every other credential-shaped variable. A container remains the real boundary; this makes host runs safe by default.

---

### CLI usability telemetry

Every `cf` (and `wrangler`) invocation an agent makes is recorded by a Node preload ([packages/eval-harness/src/cli-recorder/recorder.cjs](packages/eval-harness/src/cli-recorder/recorder.cjs)) that works however the CLI is launched — `npx`, npm scripts, `node_modules/.bin`, a global install. It logs argv, exit code, duration and output tails, and forces an invalid API token so a session can never reach a real account.

[packages/core/src/cli-usability.ts](packages/core/src/cli-usability.ts) turns a session's log into a `CliUsabilityReport` attached to each eval result (`result.cli`): invented commands and flags, retries before a command worked, commands that never worked, `wrangler` fallbacks, whether the agent used `cf cli search` / `cf docs search` before guessing, and time to first green `cf build`. `rankCommandFriction()` aggregates across sessions to show which commands trip up every agent — a usability backlog for the CLI itself.

```bash
pnpm exec tsx packages/cli/src/index.ts cli analyze --log cli.jsonl
```

Known limit: output from a child process that inherits stdio (e.g. Vite rejecting a flag forwarded by `cf dev`) is not captured, so those failures are classified by command rather than by message.

A command ended by a signal (exit 129, 130, 137 or 143) counts as terminated, not failed: that is how an agent stops a dev server, and the first pilot showed every session being charged an "unrecovered `cf dev`" for doing so. A command that ran for at least three seconds before being stopped also counts as having worked, so a `cf dev` that failed once on a busy port and then served on the next try has recovered.

---

### Measured usage: metering from runtime spans

Resource usage is measured, not estimated. The app under test is served from its **built output** (`vite preview` runs what `cf build` produced, in workerd), and the local runtime records a span for every binding operation — each D1 statement with rows read and written, each Durable Object request and SQL statement, each KV, R2 and Queue call. After grading, the harness reads those spans through the Local Explorer API and maps them to billable units ([packages/core/src/usage-spans.ts](packages/core/src/usage-spans.ts), [packages/eval-harness/src/usage-meter.ts](packages/eval-harness/src/usage-meter.ts)). No change to the project is needed and the app cannot under-report by omission.

Graders bracket their workload with `ctx.meter.begin("consume")` … `end(ops)`; spans are attributed to the phase they began in, and everything else (setup, correctness probes) is kept apart. Each result carries `usage`: per-phase `UsageCounters`, the statements responsible for the most rows, operations with no published price (Cache API, outbound fetch), and warnings when the measurement may be incomplete.

What the mapping encodes: Service Binding and RPC hops are free; a Durable Object request is one subrequest or alarm; duration is per-object wall time with a request in flight; Workflows engine bookkeeping is excluded from Durable Object usage and billed as steps (read from the explorer's workflow API); a queue message is three operations. Not observable locally, and left at zero: CPU time, Dynamic Worker loads, AI neurons, non-hibernating WebSocket messages, queue redeliveries.

The spans come from the runtime the app runs on and the explorer API is reachable from the Worker, so a project could tamper with them. They are evidence for efficiency scoring, not a security boundary.

---

### Efficiency: projected monthly bill

A correct app can still be a costly one. [packages/core/src/rate-card.ts](packages/core/src/rate-card.ts) holds the Workers Paid rate card — every rate cites the Cloudflare pricing page it was read from on `RATE_CARD_RETRIEVED_AT` — and `priceMonthlyUsage()` prices a month of usage either as invoiced (allowances and round-up rules applied) or as marginal cost (the basis for comparing two designs).

[packages/core/src/usage.ts](packages/core/src/usage.ts) projects measured usage to a task's scale. A task declares a `ScaleProfile` (how often each workload phase happens per month, how much data is retained, how many connections stay open); `projectEfficiency()` scales the per-phase `UsageCounters` to it, prices the result, and attaches findings where a primitive is used against its pricing model (table scans, KV writes on the hot path, several Durable Object calls per request, R2 lists per request, WebSockets without hibernation, Dynamic Workers without a stable id, one Durable Object carrying a high-rate path). Each finding states the measurement that triggered it and the dollars at stake.

**Scored against the reference, not a guessed target.** Every task declares its scale in [packages/core/src/tasks.ts](packages/core/src/tasks.ts) (for example "100M metered API calls a month across 5,000 tenants") with phase ids that match the phases its grader meters. `eval rebaseline` runs each reference solution through the harness three times and stores the median projected bill in [packages/core/src/reference-baselines.ts](packages/core/src/reference-baselines.ts). A candidate's cost score is `scoreCostRatio(candidate, reference)`: 100 up to 1.1× the reference, about 51 at 3×, 18 at 10×; no bonus for being cheaper. It replaces the absolute `$ / 1M ops` target in the Frontier Score's resource component whenever the run was metered. A bill missing a phase is not scored — it would be cheaper for the wrong reason — and the absolute target is the fallback.

| Task | Scale | Reference bill | Dominant line |
| --- | --- | --- | --- |
| `edge-rate-ledger` | 100M consumes / month | $457 / month ($4.57 / M) | Durable Object rows written |
| `collab-crdt-engine` | 50M edits, 500k compactions | $337 / month | Durable Object rows written |
| `durable-etl-pipeline` | 3M batches, 10M queries | $224 / month | R2 writes, D1 rows written and Workflow steps per batch |
| `edge-cache-shield` | 500M cached reads | $407 / month ($0.81 / M) | KV reads |
| `sandboxed-plugin-mesh` | 30M invocations | $85 / month ($2.84 / M) | Queue operations |

A baseline is only valid for the reference source, grader workload, scale profile and rate card it was measured with. Each one stores a fingerprint of those, and a unit test fails when it no longer matches, so changing a reference or a grader forces a re-baseline in the same change. Reference runs are repeatable to within 0.1%.

The meter is what made the references worth comparing against. The first ledger reference wrote 22 Durable Object rows per consume (a separate idempotency table, a redundant index, and an `UPDATE … WHERE seq <= ?` that rewrote already-marked rows on every dispatch); at $1 per million rows written that is about $26 per million consumes. The current one writes 3 (one state row, one event row and its unique-key entry, with pipeline progress kept as two watermarks) and sends a batch of events as one queue message, for $4.57. Scored against it, the old design gets a cost score of about 30. Rows read barely matter at $0.001 per million; rows written, queue operations and KV reads are where the money goes.

Storage is not yet part of the scored bill: local SQLite file sizes are dominated by page allocation at test volumes and do not extrapolate.

```bash
pnpm bench:eval rebaseline --task all --runs 3      # re-measure references, rewrite reference-baselines.ts
pnpm bench:eval efficiency --file results.json      # bill, per-phase cost and findings for a saved run
```

---

### Response contracts: the grader reads only what the brief defines

A grader that tests `balance === 93` grades a guess unless the brief says what `balance` is. The first pilot (four sessions, Sonnet and Opus, with and without skills, on `edge-rate-ledger`) found exactly that: every session returned `balance` as units consumed, the grader meant units left, and the balance endpoint was read for `usedUnits` and `settledUnits`, names the prompt never mentioned. All four lost the same two checks. Auditing the other tasks found the same defect in three more: WebSocket `ack` and `sync` message shapes, `opLogCount`, `prunedOps` and `matches[].doc_id` in the CRDT task; the purge request's `originId` and where tags come from in the cache task; and in the plugin task the whole plugin calling convention, including `env.CAPABILITIES`. Only the ETL task's prompt named everything its grader read.

So the contract is data ([packages/core/src/contract.ts](packages/core/src/contract.ts), [packages/core/src/task-contracts.ts](packages/core/src/task-contracts.ts)). Each task lists every response field, header and message its grader reads, with a meaning precise enough that two careful engineers would return the same number, plus the behaviour the grader relies on that is not a field (thresholds, ordering, request extras). It is used twice:

- **Rendered into the brief.** `renderTaskPrompt()` appends a "Response contract" section to the prompt for every harness, the API loop and the web UI, so the text an agent reads and the text the grader was checked against cannot drift apart.
- **Enforced against what the grader reads.** While a grader runs, `ContractObserver` ([packages/eval-harness/src/contract-observer.ts](packages/eval-harness/src/contract-observer.ts)) wraps `fetch` to the app and records each field and header the grader looks at, by endpoint (`POST /v1/consume balance`, `GET /cdn/:originId/* header x-cache-status`). Graders are unchanged; serializing a body for a log line does not count as reading it. WebSocket messages a grader parses itself go through `ctx.observe()`. `eval verify-reference` exits non-zero when a grader read something the contract does not declare, or when the reference never returns something it does.

Every result carries the observation (`contract.reads`, `undeclared`, `neverReturned`). For a candidate, `neverReturned` separates "did not follow the stated contract" from a logic bug when reading failures.

What this does not check is whether a meaning is right; a person writes those. It guarantees that every graded value has one.

---

### Configuration: graded by what it evaluates to

`cloudflare.config.ts` is a program — usually a function of the build mode and of whether the build is for a Preview. Matching its source text says little: a helper function, a spread object or a `switch` on mode all defeat a regex, and none of them say what a Preview build actually binds to. `cf build` runs the config and writes the answer as JSON (Build Output v1), so the harness grades that instead ([packages/core/src/built-config.ts](packages/core/src/built-config.ts), [packages/eval-harness/src/config-eval.ts](packages/eval-harness/src/config-eval.ts)).

A task declares the contexts it cares about and assertions over them:

```ts
config: {
  contexts: [{ id: "staging", mode: "staging" }, { id: "preview", preview: true }],
  assertions: [
    { id: "do-sqlite", description: "Every Durable Object class uses SQLite storage",
      kind: "count", of: "exports", type: "durable-object", where: { storage: { not: "sqlite" } }, max: 0 },
    { id: "preview-isolated", description: "A Preview shares no data with production",
      kind: "isolated", context: "preview", from: "production" },
    { id: "staging-complete", description: "Staging declares every production binding",
      kind: "same-bindings", context: "staging", as: "production" },
    { id: "preview-own-objects", description: "A Preview gets its own Durable Objects",
      kind: "no-self-durable-object-binding", context: "preview" },
  ],
}
```

Production is always built; each extra context is one more offline `cf build --mode <mode>` (with `CLOUDFLARE_PREVIEW_BUILD=true` for a Preview), about 300 ms each. The harness checks that the output records the context it asked for before reading anything into it, and builds production last because that is the output the grader serves.

| Assertion | Passes when |
| --- | --- |
| `count` | The number of Workers, bindings, exports or triggers matching `type` and `where` is within `[min, max]` (`max: 0` forbids) |
| `field` | A path in each Worker's built config satisfies a matcher (`observability.enabled`, `placement.mode`, …) |
| `isolated` | No database, namespace, bucket or queue named in this context is also named in the other |
| `same-bindings` | Every binding of the other context exists here with the same type (`exact` also forbids extras) |
| `no-self-durable-object-binding` | No Durable Object binding names the Worker's own class — in a Preview that binding reaches production's objects |
| `no-binding-to-worker` | No service, Durable Object or Workflow binding targets the listed Workers |

Matchers are a bare value, or `{exists}`, `{matches}`, `{oneOf}`, `{atLeast}`, `{atMost}`, `{not}`. Each assertion becomes one architecture check whose detail states what the build output contained, prefixed with the context: `[preview] Shared with "production": d1:1111… (ledger-preview/LEDGER_DB), queue:usage-queue (ledger-preview/consumer)`. A context that fails to build fails the assertions that needed it, with the build error as the detail.

`isolated` compares only resources the config names. One left for the platform to provision has no identity in the build output; the check lists those as not compared rather than assuming either way.

The required-bindings check (`arch-cloudflare-config`) now reads the built config too, and the five existing tasks assert the parts of their architecture that used to be matched in source: SQLite-backed classes, the queue consumer trigger, the Workflow export, the Worker Loader binding.

In a `where`, `key` is the binding or export name (`ORDERS_DB`) and `name` is the name of the resource it binds (`orders-preview`), falling back to the key when the resource has none.

A task whose subject is the configuration sets `config.category: "functional"`. Its assertions are then required checks, not architecture evidence: one failure and the cell is `partial`. A context marked `probe: true` is also served and handed to the grader's `probeContext(contextId, ctx)`, so the build is exercised as well as read. Responses read there are held to the same response contract.

### Task: every pull request gets a safe preview

`preview-safe-orders` is the first brownfield task and the first whose difficulty is context, not code volume ([spec](packages/core/src/task-preview-safe-orders.ts), [starter and reference](packages/eval-harness/src/tasks/preview-safe-orders)). The agent inherits a working `orders` Worker (Durable Object stock counter, D1 orders, R2 receipts, a queue for fulfilment, a nightly cron, a service binding to another team's `billing` Worker) with a production-only config. It is asked for a staging mode and for Previews that cannot reach production, and is given the account's inventory. It is not told three things about the platform, each of which a config written from habit gets wrong while still building, serving and passing a happy-path request:

| What the platform does | What a habitual config does | What catches it |
| --- | --- | --- |
| A Durable Object binding that names a Worker reaches that Worker's deployed namespace, even from a Preview of the same Worker | Keeps `bindings.durableObject({ worker: "orders", … })` | `no-self-durable-object-binding`, `no-binding-to-worker` on the preview build |
| A service binding always calls the deployed Worker | Keeps the self-binding to the `AuditLog` entrypoint, or `billing` | `no-binding-to-worker` |
| A Preview cannot consume a queue, and none exists for Previews | Keeps the producer and trigger, so orders are never fulfilled | zero queue bindings and triggers; the served preview build must fulfil an order within 3 s |
| A function-form config returns a whole config per context; nothing is inherited | Staging branch omits a binding or keeps a production id | `count` per resource, `isolated` from production |
| Cron triggers do not run in a Preview | No way to exercise the archive | `POST /__preview/archive` must work in the preview build and 404 elsewhere |

The first two are from [Preview resources](https://developers.cloudflare.com/workers/previews/resources/) (read 2026-12-09) and are the reason the reference uses `ctx.exports` for its own Durable Object and entrypoint. The local runtime cannot show them (a self-binding and `ctx.exports` reach the same local namespace), which is why they are graded from the build output.

Grading builds the project three times, reads each build output (44 assertions) and serves each build: production under load, staging and preview through `probeContext`. The reference passes all 57 checks. The untouched starter passes 37, all 20 failures on staging and preview, and is `partial` at about 78: a brownfield task has a high floor because most of the app already works, so read the status, and the failed checks, before the score. Production assertions are regression guards and weigh half; the isolation assertions weigh 3 to 5.

The assertions are tested against real build output: [test/fixtures/preview-safe-orders](test/fixtures/preview-safe-orders) holds what `cf build` wrote for the starter and the reference in each context, and [test/preview-task.test.ts](test/preview-task.test.ts) mutates the reference into each wrong answer and checks that exactly the intended assertions fail.

Found on the way: the local runtime drops the span of a request that calls a service binding with nothing behind it (here, `billing`), while keeping its children. The usage meter now counts one Worker request for each parent that is referenced and absent, and reports the number as `usage.inferredRequests`. `FLARE_BENCH_SPAN_DUMP=<file>` writes the raw spans behind a measurement.

---

## Direction 2 — Containerized `cf` CLI & Framework Generator Matrix

Located in [packages/migration-bench/](packages/migration-bench/) and [packages/core/src/frameworks.ts](packages/core/src/frameworks.ts). Runs isolated inside the `flare-bench-runner` container against the latest upstream generator and latest `cf` CLI through a **7-stage pipeline**:

1. `generate` — Non-interactive scaffold via latest generator (`@tanstack/cli`, `create-next-app`, `nuxi`, `create-astro`, `sv`, `create-react-router`, `create-solid`, `create-qwik`, `create-vue`, `@angular/cli`, `create-analog`, `create-vite`, `create-hono`, plus multi-primitive `wrangler-complex` fixture)
2. `migrate` — `cf init .` (autoconfig) or `cf migrate --force` (Wrangler migration)
3. `audit` — Transfer Completeness Audit (`cloudflare.config.ts`, adapter/plugin, `"type": "module"`, scripts, `.gitignore`, unresolved TODOs, conflicting adapters)
4. `build` — `cf build` + Build Output Specification v1 (`.cloudflare/output/v1/config.json`) validation
5. `deploy_dry_run` — Offline `cf deploy --prebuilt --dry-run`
6. `workers_check` — `cf workers check --prebuilt` startup CPU profiling (skipped for assets-only builds)
7. `smoke_test` — Live `cf dev` boot + HTTP route & content checks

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
