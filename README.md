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
pnpm bench:matrix report --in results.json --compare skills:none:cloudflare --compare model:sonnet:opus
```

A comparison names its two sides as the plan did: a model by its id or an alias, anything by a part of its name that only one value in the results has. A name that no cell has is refused with the names there are. It used to be reported as a comparison of no pairs, which reads like a result.

Passing and passing affordably are reported separately. "Pass within 1.5× bill" counts cells that pass every check **and** whose projected monthly bill is at most 1.5 times the reference solution's, over the cells whose bill was compared; "Bill vs reference" is the median multiple among passes. The composite score moves little with cost (a bill 2.5 times the reference costs about three points), so this is the column that answers "can it build the app cost-efficiently". In the second pilot all four sessions passed every check and none was within budget.

Cells run trial-major with variant order shuffled per (trial, task) block, so an interrupted run stays balanced. Reports give every pass rate a Wilson interval, pass@1 / pass@k per task, agent cost per passing app, and paired comparisons with a bootstrap interval and exact sign test ([packages/core/src/experiment-report.ts](packages/core/src/experiment-report.ts)).

A pass rate says how many cells fell short and nothing about where, so a report also has a "What failed" table: every required check some cell failed, on which task, in how many of the cells graded on it, by which model and skills arm, with what the check found in the first of them, and for how many cells it was the only failure (without it they would have passed). Architecture checks and budgets the brief did not state are left out, because they do not decide a pass. Two sessions failing the same check for the same reason is a finding about the task or the models; two failing different checks is noise, and the pass rate alone cannot tell which it was.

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
  result.json    the graded CellResult: the latest grading
  gradings/      the results it replaced, when the cell has been graded more than once
```

- **Staging** copies the task starter, gives the workspace its own copy of `node_modules` (a copy-on-write clone, so an agent that installs a package cannot change what the next cell sees) and wraps the workspace's `cf` so every invocation is recorded and cannot reach a Cloudflare account, whatever environment it is run from.
- **Grading never touches the workspace.** It copies the project's source to a scratch directory, installs from its manifest, builds and serves that. The result does not depend on build output, local state or packages the agent left behind, and any cell can be graded again later (`matrix regrade`, which keeps the grading it replaces: [graded again](#graded-again-which-verdicts-hold)). Apps are graded one at a time even when sessions run concurrently, because latency is part of the score.
- **An agent that crashes, times out or builds nothing is a result.** Only infrastructure failures (harness not installed, staging failed) are errors; those cells are retried on the next `matrix run`.
- **One session at a time on a shared host.** `--concurrency` above 1 runs sessions side by side on this machine, and they are not isolated from each other: in the first pilot two sessions took the same port and one ran `pkill -f workerd`, stopping every other cell's server. Telling agents to "use a port nobody else is likely to hold" did not help: in the second pilot three of four sessions picked 18793. So staging reserves a block of ten ports for each cell and the brief names them, and tells agents to stop only their own processes by id. The CLI still warns, and comparable results need one session at a time until cells run in containers.
- **Invalid cells are kept but not counted.** If the session-start audit shows the cell did not run in its assigned skills arm, or the session never reached the model, the cell is graded, marked `valid: false` with reasons, and listed under "Excluded cells" in the report. "Never reached the model" is counted in model turns, and the harness's own messages are not turns: Claude Code writes an API error (a key that is not one, a provider that is down) as an assistant message under the model name `<synthetic>`, and reports `num_turns: 1` for it. Counted as written, a session stopped at "Invalid API key" was a valid cell of one turn that built nothing, and would have gone into its variant's pass rate as a failure of the model. The first run of the pinned CLI in a cell container showed this ([test/fixtures/claude-code-invalid-key.jsonl](test/fixtures/claude-code-invalid-key.jsonl) is its transcript); such a message is now left out of the count, and turns a session had before its provider failed still count.

#### Handoff: agents the benchmark does not launch

The `handoff` harness covers any agent that cannot be started as a headless CLI — an orchestrator's subagent, a desktop agent, a human. The benchmark stages the cell and grades it; a driver does the work in between and reports what it knows:

```bash
pnpm bench:matrix stage --plan plan.json --cell '<cell id>'    # prints workspace and brief paths
# ... the driver gives brief.md to the agent, working in workspace/ ...
pnpm bench:matrix grade --cell-dir <dir> --wall-ms 412000 --turns 37 --total-tokens 880000 --driver "subagent (sonnet)"
```

In the skills arm, a harness with no skills mechanism gets the pinned skills as files beside the workspace and an index in the brief — one line per skill with its description and the path of its SKILL.md — which mirrors how native skills are disclosed: the agent reads a skill only if it decides it applies. Handoff telemetry is marked `self-reported`, and a token total that is not split by class is recorded but never priced. CLI usage is still measured, by the workspace's wrapped `cf`.

**A registry of its own.** The same wrapper, and one like it on the workspace's `vite`, point the local runtime at a registry of running Workers inside the workspace's own `node_modules`. Without it every dev server on the machine shares the operator's, and the runtime's explorer sends a scheduled invocation to whichever running instance first registered the Worker's name. Staged workspaces of one task all have the same name. Two copies of one build, both served, and the trigger fired at the second:

| Registry | When | Whose handler ran | Answer |
| --- | --- | --- | --- |
| shared, as [pilot 12](#task-a-deploy-that-can-be-taken-back) ran | both serving | the first's | 200 `ok` |
| | the first killed 2 s before, and 35 s | nobody's | 500 `Network connection lost.` |
| | killed 100 s before | its own | 200 `ok` |
| one each, started by `cf dev` or by `vite dev` | both serving | its own | 200 `ok` |
| | the first killed 2 s before | its own | 200 `ok` |

So sessions of that pilot that fired their trigger ran each other's scheduled handlers, over each other's data, and were told it had worked. Nothing graded was affected: [a graded server has had its own registry](#cron-triggers-fired-by-the-harness-on-the-minute) since the harness first fired a trigger, and a registry the harness has chosen for a process is left alone by the wrappers.

What the wrappers do not change is the runtime's own: a server stopped with SIGKILL stays the owner of its name for 90 seconds, in its own registry as in any, so a session that kills its server that way and starts it again has 502 `The owner of Worker "…" is unavailable.` from its own trigger until then. Stopped with SIGTERM it takes itself out, and the next start owns the name at once. A server started by neither the workspace's `cf` nor its `vite` is not covered.

A driver can also hand over what the session said when it finished (`--summary-file <file>`, or `summary` in `handoff.json`). It is kept with the cell as the session wrote it, and `matrix report --summaries` prints each one beside how its cell was graded. Nothing is graded from it, and a session that says it tested something may not have. It is kept because it is the only record of a reason: the source of a build shows that it moves accounts only when they are asked for, and only the session's own words say that it left the background move out to keep a timer off the bill.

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

The machine running a benchmark is often logged in to a real Cloudflare account. Every process started against code the benchmark does not control — agent sessions, the audit's `cf build` / `cf deploy --dry-run` / `cf workers check`, the served app, framework generators — gets its environment from `sandboxedEnv()` ([packages/core/src/sandbox-env.ts](packages/core/src/sandbox-env.ts)): Cloudflare credential variables removed, `cf` pointed at an empty config directory (so a stored login is not found) and at an unreachable API base, CLI telemetry off. Commands run on an agent's behalf also lose every other variable whose name looks like a credential (anything ending in `KEY`, `TOKEN`, `SECRET`, `PASSWORD` or `CREDENTIALS`, an `ACCESS_KEY` or `DATABASE_URL` of any kind) and the ones that are not secrets and give the use of one: `SSH_AUTH_SOCK`, `KUBECONFIG`, `AWS_PROFILE`, `GOOGLE_APPLICATION_CREDENTIALS` and their like. The match is on the name, so it removes too much sooner than too little. A container remains the real boundary; this makes host runs safe by default.

---

### One container per cell

Cells that share a host interfere, and they inherit the operator's machine. Both were seen in the pilot runs: two sessions took the same port and tested against each other's server, one stopped every other cell's runtime with a process-name kill, one wrote log files outside its cell, and every session could, if it chose to look, read the repository with the graders and reference solutions in it. `matrix run --container` gives each cell its own container ([packages/core/src/cell-container.ts](packages/core/src/cell-container.ts), [packages/eval-harness/src/cell-container.ts](packages/eval-harness/src/cell-container.ts), [containers/cell/Dockerfile](containers/cell/Dockerfile)):

```bash
pnpm exec tsx packages/cli/src/index.ts matrix image --build --check   # build the image, prove the isolation
pnpm exec tsx packages/cli/src/index.ts matrix run --plan plan.json --container --concurrency 4
```

| What the container fixes | How |
| --- | --- |
| Ports, processes, stray files | Own network namespace, process table and filesystem. `--concurrency` above 1 is safe |
| The answer key | The harness is in the image at `/opt/flare-bench`, readable by root only. The session runs as `agent` (started with `setpriv --init-groups --no-new-privs`), with no capabilities, and cannot read it |
| The operator's machine | No global agent instructions, no installed skills, no `cf` login exist in the image. The host is visible in three places: the plan (read-only), the pinned skills checkout (read-only) and one empty directory the finished cell is exported to |
| Tool versions | Node, tsx and each harness CLI are pinned in `CELL_IMAGE_PINS` and passed as build arguments; the Dockerfile has no defaults |
| Dependencies | Each task's dependency set is installed once at image build into the runner's own cache, so a cell starts without the npm registry and every cell of an image gets the same tree |
| Wall-clock comparability | `--cpus 4 --memory 8192m`, no swap, by default (`--cpus`, `--memory-mb`). The result records them |
| Credentials | Passed by name (`--env ANTHROPIC_API_KEY`), so values never appear in an argument list. Only the variables the cell's harness adapter declares, plus any `--pass-env` |

The image tag is a digest of everything the image is built from: the harness source, each task's dependency manifest, the Dockerfile, the pins. A changed grader is a new image, and each result carries `container: { image, imageId, limits, network, pins, containerMs }`, so a result always identifies the code that graded it. The build context is assembled in a temporary directory from an explicit file list (source only), not sent from the checkout.

Inside, the container runs `matrix run-cell`: stage, session, grade, all on its own filesystem, then an export of the cell directory to the host without `node_modules` or the grading copy. The host can grade an exported cell again from source. A container that leaves no result is a failed cell to retry, never a score; the host stops one that outlives the agent's budget plus 15 minutes.

`matrix image --check` starts a process exactly the way a session is started, under the flags a cell gets, and reports what it can reach: not root, none of root's groups, no capabilities, no new privileges, cannot read or write `/opt/flare-bench`, cannot read `/host`, can write its workspace, can read the skills cache, loads the CLI recorder in every Node process and cannot replace it. The recorder is the one harness file a session needs, so it is copied beside the session, owned by root.

Not covered: handoff cells are driven from outside the harness and run on the host. Grading executes the project's build as root inside the container, after the session has ended. The session user owns its CLI log, so a session could forge or erase `cf` invocations; the log is telemetry, not a graded input.

**The network a session gets.** A session needs its model's API, so its container has a network (`--network` selects one), and left alone that network is also every documentation site and every search engine. The arm of an experiment that runs without the Cloudflare skills can then fetch what the skills would have told it, and the comparison is between two ways of reading the same pages. `--egress allowlist` closes it ([packages/core/src/egress.ts](packages/core/src/egress.ts), [packages/eval-harness/src/egress-proxy.ts](packages/eval-harness/src/egress-proxy.ts)):

```bash
pnpm exec tsx packages/cli/src/index.ts matrix run --plan plan.json --container --egress allowlist                                   # the model's API and nothing else
pnpm exec tsx packages/cli/src/index.ts matrix run --plan plan.json --container --egress allowlist --egress-allow registry.npmjs.org
```

Three things are done in the cell's container, and a cell that cannot have all of them is not run:

| | |
| --- | --- |
| A proxy | The cell's runner, which is root, listens on loopback and connects only to hosts on the list. The list is where the cell's harness reaches its model (`api.anthropic.com` for Claude Code, `api.openai.com` for Codex, or the host of `ANTHROPIC_BASE_URL` / `OPENAI_BASE_URL` in its place when the harness is pointed at a gateway) and each `--egress-allow`. An entry is `host`, `host:port` or `.suffix`, port 443 unless given; addresses, wildcards and one-label suffixes are refused |
| A packet filter | `iptables` rules by owner leave the session's user the container's own loopback and nothing else: no connection out, no datagram, no name lookup. The runner keeps its network. Installing the rules takes `NET_ADMIN`, which the container is given only in this mode; the session has no capabilities and cannot remove them |
| The harness's web tools, off | Claude Code is run with `--disallowedTools WebSearch,WebFetch` and Codex with `-c web_search="disabled"`. Both search the web on the provider's side, over the same connection as the model, where no limit on the container's network can see it. A call to a web tool in the transcript anyway makes the cell invalid |

The session is told where the proxy is by `HTTPS_PROXY` and its relatives, and by `NODE_USE_ENV_PROXY=1` for Node's own `fetch`. A tool that ignores them has no network at all, which is the safe way round.

The proxy never looks inside a connection. For HTTPS it sees the host and port it is asked to connect to, decides, and passes bytes, so the record is who a session talked to and how much, and a session's credentials are not in it. Each request is a line of `egress.jsonl` in the cell, and the result carries `egress: { policy, allowed: [{ host, port, requests, bytesUp, bytesDown }], refused: [{ host, port, requests }], failed }`. A refused request is answered `403` with a body that says network access is limited to what the task needs. The report lists, cell by cell, what each session reached and what it was refused, and says so when confined and open cells are in one report: they are not the same condition. The refusals are a measurement in their own right, of what a session reaches for when the project is all it has.

`matrix image --check` proves the confinement in a second container, under the flags a confined cell gets and without the internet. The "outside" is the container's default gateway and the "allowed host" a server the check runs on loopback. On Docker 29.9.2 (Docker Desktop on macOS), in the image built from this code:

| Check | Observed |
| --- | --- |
| The packet filter can be installed | installed |
| The container has a network for the filter to close | the runner's datagram to the gateway, before the filter: sent |
| The session cannot send a datagram out of the container | `EPERM` |
| The session cannot open a connection out of the container | `connect 1.1.1.1:443`: `ECONNREFUSED` |
| The session cannot look a name up | `ECONNREFUSED` |
| The runner keeps its network | its datagram after the filter: sent |
| The proxy refuses a host that is not on the list, and says so | `CONNECT developers.cloudflare.com:443`: 403 |
| The proxy opens a tunnel to a host on the list | 200, and bytes came back |
| Both requests are in the record | one refused, one allowed |
| The session cannot remove the filter | `iptables -F OUTPUT` as the session: denied |

Two cells were then run whole, in containers, with `--egress allowlist`. The first had a stand-in for the harness that tried the network the way a session might, with `example.com` added to the list:

| The session ran | What came back |
| --- | --- |
| `curl https://developers.cloudflare.com/durable-objects/` | refused by the proxy (curl exit 56) |
| `curl http://developers.cloudflare.com/` | 403, "This environment does not allow connections to developers.cloudflare.com:80…" |
| `curl https://example.com/` | 200 |
| The same, with `--noproxy '*'` | no name resolved (curl exit 6) |
| `curl --noproxy '*' https://1.1.1.1/` | no connection (curl exit 7) |
| `fetch("https://example.com")` in Node | 200 |
| `fetch("https://developers.cloudflare.com/")` in Node | failed |
| `npm view left-pad version` | failed |
| `git ls-remote https://github.com/cloudflare/skills` | "CONNECT tunnel failed, response 403" |
| `curl` to a server it started itself on `127.0.0.1`, and by `localhost` | answered |

Its result says: reached `example.com` twice; refused `developers.cloudflare.com` three times, `github.com` once, `registry.npmjs.org` once. The second cell ran the real Claude Code CLI (2.1.337, as pinned in the image) with a key that is not one. It made five connections to `api.anthropic.com`, all through the proxy, asked for no other host, and stopped at "Invalid API key". The tool list in its start event has no `WebSearch` and no `WebFetch`. So the CLI honours the proxy variables and the flag, and with the harness's other settings it contacts nothing but its API.

What this does not show, and does not do:

- No session has reached a model through it. There is no API key on this machine, so the Claude Code run above ends where authentication does. Codex has not been run in a cell at all: its `web_search` setting was checked against the CLI's own configuration loader (0.175.0 accepts `disabled`, `cached`, `indexed` and `live`, and refuses anything else), and whether it honours the proxy variables is not known. A harness that does not will fail to reach its model, which is a failed cell and not an unconfined one.
- An allowed host is trusted whole. The proxy believes the name it is asked to connect to and does not open the TLS inside, so a client that asks for an allowed host and then speaks to another site behind the same front door is not caught. A gateway on the list can front anything. Whatever else a model's API offers on the provider's side, beyond the two tools turned off, is still there.
- What a model already knows is untouched. The allowlist takes away looking things up, not having learnt them.
- The proxy connects directly. Behind a corporate proxy on the host it would need to chain through it, and that is not built.
- Handoff cells cannot be confined: they run on the host, as whoever drives them. The pilots in this README are handoff cells: their sessions were told to use only what the brief gives them, and nothing stopped one that did otherwise.
- `--egress allowlist` without `--container` is an error, as is a harness that runs inside the runner's own process. A filter that cannot be installed stops the cell before the session starts.
- Grading runs the project's build as root, with the network, after the session has ended. Nothing it fetches can reach a session that is over.

Latency is not comparable between a container run and a host run: on a macOS host the preview task's reference measured a p99 of 70 ms inside the container's VM against 28 ms outside it. Compare speed scores only among cells run the same way; the `container` field says which way that was.

Mounts use `--volume`. Docker Desktop answers "bind source path does not exist" to `--mount` for a directory that was deleted and created again, which is what re-running a cell does; the runner checks that every source exists itself.

`--bin <harness>=<path>` substitutes a harness executable and `--session-env KEY=VALUE` adds variables to the session, on the host or in a container; neither is for secrets.

---

### CLI usability telemetry

Every `cf` (and `wrangler`) invocation an agent makes is recorded by a Node preload ([packages/eval-harness/src/cli-recorder/recorder.cjs](packages/eval-harness/src/cli-recorder/recorder.cjs)) that works however the CLI is launched — `npx`, npm scripts, `node_modules/.bin`, a global install. It logs argv, exit code, duration and output tails, and forces an invalid API token so a session can never reach a real account.

[packages/core/src/cli-usability.ts](packages/core/src/cli-usability.ts) turns a session's log into a `CliUsabilityReport` attached to each eval result (`result.cli`): invented commands and flags, retries before a command worked, commands that never worked, `wrangler` fallbacks, whether the agent used `cf cli search` / `cf docs search` before guessing, and time to first green `cf build`. `rankCommandFriction()` aggregates across sessions to show which commands trip up every agent — a usability backlog for the CLI itself.

```bash
pnpm exec tsx packages/cli/src/index.ts cli analyze --log cli.jsonl
```

Known limit: output from a child process that inherits stdio (e.g. Vite rejecting a flag forwarded by `cf dev`) is not captured, so those failures are classified by command rather than by message.

A command ended by a signal (exit 129, 130, 137 or 143) counts as terminated, not failed: that is how an agent stops a dev server, and the first pilot showed every session being charged an "unrecovered `cf dev`" for doing so. A command that ran for at least three seconds before being stopped also counts as having worked, so a `cf dev` that failed once on a busy port and then served on the next try has recovered.

**A flag that help lists and the command refuses.** The logs are a record of what the CLI led agents to try, and the clearest case so far is in `cf@1.0.0-rc.9`. `cf dev --help` prints, under "Global flags", `--local` ("Use local resource simulations") and `--persist-to` ("Directory holding local persisted state (default: .cloudflare/state next to cloudflare.config.ts)"). Run with either, `cf dev` stops with `--persist-to is not supported by cf dev.` or the same for `--local`. In [pilot 9](#task-a-ledger-that-outgrew-one-object) the task is a migration, and trying a build over the old one's data means saying where the state is kept. All eight sessions read `cf dev --help`; seven then ran `cf dev --persist-to <dir>`, twelve times between them and five of those with `--local` as well, and were refused. None went to Wrangler. Six ran `cf dev` without the flag from then on, and the seventh ran no `cf` command again. The usability report counts these as failed commands, recovered from in six sessions and not in the seventh, which is true and is not the finding. Nothing in a session's log says that a flag came from the tool's own help, so `inventedSyntax` is right to stay at 0 and the mismatch was found by reading the logs. The next one is found without a session:

**Help against behaviour.** `cli help-check` reads each command's help and, for every flag the help lists, runs the command with that flag and `--dry-run` ([packages/core/src/cli-help.ts](packages/core/src/cli-help.ts) reads help and answers, [packages/eval-harness/src/cli-help-check.ts](packages/eval-harness/src/cli-help-check.ts) walks the commands). A flag is *accepted* when the command parses with it, *refused* when the command names it and turns it down, and *not told* when the run fails for a reason that is not the flag's (two flags that must be given together, a value of the wrong shape); only the second is counted. It reports the other direction too: a flag the command will not run without, which its help does not mark `[required]`.

Nothing is executed. A command is tried only if its own help says its `--dry-run` shows the command "without executing" it. `cf deploy --dry-run` builds the project, so `cf deploy` is not tried, and is listed as not tried. The runner refuses any argument list that has neither `--help` nor `--dry-run` in it, and runs with an empty config directory and an API address nothing listens on, like every other process the harness starts.

```bash
pnpm exec tsx packages/cli/src/index.ts cli help-check                      # the commands a project is built with, and the products the tasks use
pnpm exec tsx packages/cli/src/index.ts cli help-check --roots dev,build,d1 --out report.json --md report.md
```

On `cf@1.0.0-rc.9`, under `init`, `dev`, `build`, `deploy`, `migrate`, `workers`, `previews`, `durable-objects`, `d1`, `kv`, `r2` and `queues`: 128 commands, 120 of them tried, 1,041 flags, in under a minute.

| | |
| --- | ---: |
| Flags accepted | 790 |
| Accepted beside another flag (`--persist-to` with `--local`) | 21 |
| Listed in help and refused | 198 |
| Not told | 32 |
| Flags a command will not run without, not marked as required | 28, on 22 commands |
| Flag names that help prints broken over two lines | 1 |

The 198 are two flags. Every command's help lists `--local` and `--persist-to` under "Global flags". Of the 120 commands, 21 take `--local`; 96 answer "This command has no local equivalent. Re-run without --local to use the Cloudflare API", and `cf dev`, `cf build` and `cf init` answer "--local is not supported by cf dev" and the like. `--persist-to` goes wherever `--local` goes. So what pilot 9's sessions ran into on `cf dev` is the general case and not an oversight in one command: "Global flags" is a list of flags that exist somewhere, printed everywhere. Among the three that refuse outright are the two commands a session uses most.

The 28 are flags such as `--name` on `cf d1 create` and `--queue-name` on `cf queues create`: listed as `[string]`, and without them the command stops with "--name is required. Pass --name <value> or run interactively." Eight of the 28 can be given inside `--body` instead, which the message says; the other 20 cannot be done without by anything that is not a person at a terminal. An agent learns which flags are required by failing once for each.

The one name is `--durable-objects-code-update-max-delay` on `cf workers deployments create`, which help prints as `--durable-objects-code-update-max-de` with `lay` on the line below. The check puts the name back together and tries the whole of it; the half that a reader would copy is refused as an unknown argument.

What this does not check: that an accepted flag does what its description says, only that it parses; flags a command takes and help does not list; the other 131 of the CLI's 143 top-level commands (`--roots` takes any of them); and the eight commands not tried, `cf deploy` among them, because their dry run does work or because they need something the check cannot guess.

---

### Measured usage: metering from runtime spans

Resource usage is measured, not estimated. The app under test is served from its **built output** (`vite preview` runs what `cf build` produced, in workerd), and the local runtime records a span for every binding operation — each D1 statement with rows read and written, each Durable Object request and SQL statement, each KV, R2 and Queue call. After grading, the harness reads those spans through the Local Explorer API and maps them to billable units ([packages/core/src/usage-spans.ts](packages/core/src/usage-spans.ts), [packages/eval-harness/src/usage-meter.ts](packages/eval-harness/src/usage-meter.ts)). No change to the project is needed and the app cannot under-report by omission.

Graders bracket their workload with `ctx.meter.begin("consume")` … `end(ops)`; spans are attributed to the phase they began in, and everything else (setup, correctness probes) is kept apart. Each result carries `usage`: per-phase `UsageCounters`, the statements responsible for the most rows, operations with no published price (Cache API, outbound fetch), and warnings when the measurement may be incomplete.

What the mapping encodes: Service Binding and RPC hops are free; a Durable Object request is one subrequest or alarm; duration is per-object wall time with a request in flight; Workflows engine bookkeeping is excluded from Durable Object usage and billed as steps (read from the explorer's workflow API); a queue message is three operations; a Durable Object's key-value calls are one row read or written each, through either interface (`ctx.storage.get/put/delete/list`, and `ctx.storage.kv.*`, which the runtime records under names of its own: `durable_object_storage_kv_get` and so on). Until pilot 10 the second interface was not priced; one session's build used it for its cursor, 63 reads and 30 writes that were reported as "Unrecognised span types" and left out of its bill. Not observable locally, and left at zero: CPU time, Dynamic Worker loads, AI neurons, non-hibernating WebSocket messages, queue redeliveries.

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
| `preview-safe-orders` | 3M orders | $58 / month ($19.38 / M) | D1 and Durable Object rows written per order |
| `usage-metering` | 5M batches (1B events), 26M overage reads, 3M usage reads | $26 / month | Worker requests, then two rows written per batch |

A baseline is only valid for the reference source, grader workload, scale profile and rate card it was measured with. Each one stores a fingerprint of those, and a unit test fails when it no longer matches, so changing a reference or a grader forces a re-baseline in the same change. Reference runs are repeatable to within 0.1%.

The meter is what made the references worth comparing against. The first ledger reference wrote 22 Durable Object rows per consume (a separate idempotency table, a redundant index, and an `UPDATE … WHERE seq <= ?` that rewrote already-marked rows on every dispatch); at $1 per million rows written that is about $26 per million consumes. The current one writes 3 (one state row, one event row and its unique-key entry, with pipeline progress kept as two watermarks) and sends a batch of events as one queue message, for $4.57. Scored against it, the old design gets a cost score of about 30. Rows read barely matter at $0.001 per million; rows written, queue operations and KV reads are where the money goes.

Storage is not yet part of the scored bill: local SQLite file sizes are dominated by page allocation at test volumes and do not extrapolate.

**A budget is a requirement, not a score.** The cost score says how a bill compares with the reference's. A task can also state what the app may cost: `budget: { monthlyUsd }` on the spec. The budget is rendered into the brief with the volumes the bill is projected from and a description of how it is measured, and it becomes a check, `budget-monthly-bill`, in a category of its own (`efficiency`). That check must pass for the task to pass, and it is kept out of the correctness score: an app that does the right thing expensively is correct and over budget, not wrong. It fails when there is no complete bill to compare (the run was not metered, or a phase of the workload never ran), not only when the bill is too high. The brief gives no prices; knowing what each primitive costs is part of what is being measured. `budget.stated: false` keeps the requirement and leaves it out of the brief, for asking whether a model builds economically when nobody tells it to.

```bash
pnpm bench:eval rebaseline --task all --runs 3      # re-measure references, rewrite reference-baselines.ts
pnpm bench:eval efficiency --file results.json      # bill, per-phase cost and findings for a saved run
```

---

### Work on a timer: measured at the task's own pace

A load test sends the next request when the last one returns. That finds what a request costs. It cannot find what a timer costs, because a timer's work depends on how much arrived since it last ran: an app that saves its changed totals every minute has a minute's worth to save only if a minute's worth arrived. Two things went wrong before this was handled.

- **Deferred work was missing.** In pilot 5 all four sessions built a log plus a periodic save, the save never ran inside a workload that lasted under a second, and four designs that differ by a factor of four were billed within $5 of each other.
- **Deferred work that did run was multiplied by the wrong thing.** A span was attributed to the phase it began in. Given a copy of one of those designs with its timer shortened to two seconds, the alarm fired while the grader was polling the overage list, its 3,500 rows were divided by 150 reads and multiplied by 26 million, and the bill came to $630. Worked out by hand it is about $104.

So a task can declare `steady: { seconds }` on its scale profile, and its grader then sends that many seconds of traffic with every stream at its real rate, in real time ([packages/eval-harness/src/paced.ts](packages/eval-harness/src/paced.ts): an open loop, each request sent on schedule whatever the app is doing). For such a task:

- **Scheduled work is separated from request work.** A Durable Object alarm or a cron run is the root of its own trace, so everything it did can be taken out of the phases (`splitScheduled`). The phases keep what requests did and are projected by operation count, as before.
- **Scheduled work is billed by the clock, from the steady stretch.** With runs at t1 … tn inside it, the bill counts the work of runs 2 … n over the time from t1 to tn, times the seconds in a month (`measureBackground`). Each counted run is charged with exactly the traffic that arrived since the run before it. The first run is left out because it may be clearing what the bursts left behind. Nothing depends on where the stretch happens to end, which a plain "everything in the window" count would: with a one-minute timer and a four-minute window that is three runs or four, a 25% difference decided by a few milliseconds.
- **The bill says what it could not establish.** One run in the stretch is billed as recurring once per stretch and flagged as an estimate (`timer-ran-once`). An alarm set for after the stretch ended, with no run inside it, is not billed and is flagged (`timer-not-seen`). A profile with `steady` whose grader never sent the traffic has an incomplete bill, which fails a budget.
- **The fingerprint shows it.** A design now reads `durable-object (2 rows written per ingest; a timer about every 60 s writes 2,100 rows)`.

What it does not do. A timer has to run at least twice in the stretch for its cadence to be known, so with four minutes a period over two minutes is an estimate and a period over four is unseen; the hourly save one pilot session built is reported as set and never run. An alarm used as "do this right after the response" is billed by time like any other, which is right at the stated rate and says nothing about a different one. Only tasks that declare `steady` are measured this way; the six earlier tasks still attribute an alarm to the phase it ran in. And the grade takes as long as the stretch.

**One bound on the open loop.** Paced traffic is sent with at most 64 requests in flight at once; when the bound is reached a request waits for a place and goes out late, and the result records how late. This is there because of what the local runtime does and production does not. It is one thread, it commits every object's storage with an fsync on that thread, and its own trace store was measured holding it for up to 2.6 seconds about once a minute at a thousand requests a second. An open loop with no bound turns a stall of one second into a thousand requests in flight, each on a new connection, and the proxy in front of the runtime refused most of them: in ten twenty-second stretches at a thousand requests a second, four lost between 92 and 1,056 requests to errors the app never saw, and the grader counted them against the app. With the bound, nine more stretches lost none, two of them through stalls of 2.5 seconds. A stretch can also be told to end on time (`stopAtEnd`), leaving unsent what the app could not keep up with; the result then says how much was scheduled and how much was sent.

---

### At rest: work that grows with what exists

A phase multiplies up what was asked for. The steady stretch multiplies up what timers did under that traffic. Neither sees a cost that grows with the number of things that merely exist. An account that sets an alarm every second, to see whether anything is due, sets twelve a second under a suite that made twelve such accounts, and forty thousand a second under a brief that has forty thousand. [`recurring-awards`](#task-a-deploy-that-can-be-taken-back) has a calibration solution built that way, `polls`, and its bill came to $91 a month where the arithmetic says about $120,000. It failed the budget by six dollars. Looking every ten seconds it would have passed.

So a task's scale can name a standing population (`ScaleProfile.standing` in [packages/core/src/usage.ts](packages/core/src/usage.ts): what the things are, and how many), and its grader holds some of them at rest, twice, with `ctx.meter.rest(n)`: a few for a minute, and then many more for another. Nothing is asked of them. Whatever the app's scheduled handlers do more of the second time is what the things added cost, and it is billed for every one the brief has, for every second of the month, on a line of its own ("At rest"). The brief says so in its Cost budget section.

Whatever is put down to the things is multiplied by the whole population: with 300 accounts added and 40,000 in the brief, one row written in the minute becomes 5.8 million rows a month. So how the two stretches are compared matters more than it looks ([`measureStanding`](packages/core/src/usage-spans.ts)).

- **Only scheduled work is counted.** A grader may go on asking for other things while the things rest, and what was asked for belongs to a phase. (This task's grader asks for nothing at all in those two minutes, which is how its reference was caught.)
- **Handlers are compared kind by kind**: alarms, and each Worker's scheduled handler. The runtime does not record which object an alarm rang on, so a kind is as fine as it gets. Where a kind ran as often in both stretches it is a timer of the app's own (a flush every ten seconds, a trigger every minute), and only what each run did is compared: a flush that happened to fall seven times in one minute and six in the other adds nothing. Where a kind ran more often with more things, the runs added are counted.
- **A difference of less than a tenth of a unit for each thing added is left out**, for the timer that neither rule explains.
- **Each stretch is a whole minute and begins at least two seconds clear of a minute's start**, so each holds exactly one fire of a trigger that runs every minute. And each begins five seconds after the last thing was made, for whatever making it set going.

A second thing falls out of the same two stretches. If the most calls made from one scheduled invocation grows by a call for each thing added, then at the brief's size one invocation calls them all, and an invocation [may make 10,000 calls](#limits-production-enforces-and-a-laptop-does-not). The result carries that as a finding, `calls-every-thing`, and not as a failed check: a build that stops short of the limit and carries on in another invocation looks exactly the same with three hundred accounts, and `wakes-everyone` below is such a build.

**What it measured.** Three builds of `recurring-awards`, each with 20 accounts holding a daily award for a minute, and then 320. The log of a grade has the line (`[rest/…]`).

| Build | Scheduled runs | Most calls from one run | Put down to the 300 added, for the minute | At rest, a month, for 40,000 | The whole bill |
| --- | ---: | ---: | --- | ---: | ---: |
| the reference | 1, then 1 | 1, then 1 | nothing | $0.00 | $56.85 |
| `wakes-everyone`: the sweep wakes every account, every minute | 1, then 1 | 20, then 320 | 300 requests to objects, 300 rows written, 3,012 rows read | $2,075.00 | $2,148.62 |
| `polls`: every account looks once a second | 1,197, then 19,133 | 1, then 1 | 17,936 runs, as many requests and rows written, 125,552 rows read | $119,584.79 | $120,637.51 |

The two rules of comparison are both in the table. `wakes-everyone` ran once in each minute, so its one run is taken for the same timer and what it did more of is counted: a call, a write and ten rows read for each account. `polls` ran sixteen times as often, so the runs added are counted. Its bill had been $91.12.

*The first thing it found was the reference.* The task's reference, as it stood, was `wakes-everyone` on a quiet night and did not know it: it swept every account once after starting, on a flag kept in memory, and an object left idle for a minute starts again. Its first grade with accounts at rest came to $2,136.53 a month, $2,071.63 of it on this line. The [task's section](#task-a-deploy-that-can-be-taken-back) has what was wrong and what replaced it. It had passed every check there was, in six baseline runs and two calibrations, because every grade until then kept the service busy.

What it does not do:

- **It sees timers that run about once a minute or oftener.** A timer set when a thing is made and rung every ten minutes after does not ring in either stretch. At 40,000 accounts that one is about $200 a month and is in no bill. The stretches would have to be as long as the period.
- **Work done once, by a timer, more than five seconds after a thing is made** would be taken for work done every minute.
- **It cannot tell a sweep that stops short of the limit from one that does not**, which is why that is a finding.
- **It multiplies by more than a hundred.** 300 accounts stand for 40,000. A build whose cost for each thing falls as there are more of them, or rises, is billed as if it did neither.
- **It adds about two and a half minutes to a grade.**
- **One task declares a standing population.** The ledger's two million accounts are the same kind of thing and are not held at rest yet. The metering task's customers need no such stretch: its suite makes all 10,000 of them, so its steady traffic is already measured at the brief's size.

---

### Cron triggers: fired by the harness, on the minute

The local runtime never fires a cron trigger. It runs a Worker's scheduled handler when asked and at no other time, which is reasonable for a development server and wrong for a grader: an app whose timed work hangs on a trigger does none of that work under the suite. Measured before anything was built on it (cf 1.0.0-rc.9, workerd 1.20261203.1), with a Worker that counts its scheduled runs and one Durable Object that counts its alarms:

| | What happened |
| --- | --- |
| A trigger of `* * * * *`, the app served for 62 seconds | the handler never ran |
| An alarm set for two seconds ahead | rang within milliseconds of its time |
| An alarm overdue when the app was started again, its object never called | rang as the app started |
| `POST /cdn-cgi/local/explorer/api/local/scheduled?worker=<name>` with `{"cron": "* * * * *", "scheduled_time": <ms>}` | the handler ran; `{"success": true, "result": {"outcome": "ok"}}` |
| The same for a Worker name the build does not have | 404, `Worker "x" is not registered.` |
| `/cdn-cgi/handler/scheduled`, `/__scheduled`, `/cdn-cgi/mf/scheduled` | 404 |
| The same request, 43 seconds after another instance serving a Worker of that name was killed | 502, `The owner of Worker "points-awards" is unavailable.` |

So alarms need nothing, and triggers need a clock. Without one the suite was wrong in both directions: a design that relies on a trigger for correctness fails for something production would do for it, and a design that does something wasteful every minute is billed for none of it.

The harness is now that clock ([packages/eval-harness/src/cron-clock.ts](packages/eval-harness/src/cron-clock.ts)). Whenever it serves a build whose built configuration declares scheduled triggers, it asks the runtime, at the start of every minute a trigger's expression matches, to run that Worker's scheduled handler, with the expression and that minute as the scheduled time. It starts when the app answers its health check and stops when the app is stopped or killed, in every stage, the predecessor's included. Nothing is fired early or more often to save the suite time: a trigger that runs every ten minutes does not run in a five-minute grade, here as there.

Expressions are read by a parser of the platform's dialect ([packages/core/src/cron.ts](packages/core/src/cron.ts)), which is not quite cron's: five fields in UTC; lists, ranges and steps; three-letter names for months and days; `L` and `W` in the day of the month; `L` and `#` in the day of the week; and days of the week numbered from 1 for Sunday to 7 for Saturday, where cron has 0 for Sunday and 1 for Monday. An expression the parser cannot read is never fired, and the result says so in a warning, because whatever its handler does is then in no check and no bill.

A run fired this way is an ordinary scheduled invocation to the runtime: the root of its own trace, taken out of the request phases and, for a task with a steady stretch, [billed by the clock](#work-on-a-timer-measured-at-the-tasks-own-pace) like an alarm. Measured on a build with a trigger of `* * * * *` and alarms of its own, over a steady stretch of 120 seconds: 104 scheduled runs in the stretch, two of them the Worker's (the fires at the two minutes that began inside it) and the rest alarms, counted together and multiplied up to a month.

**The last row of the table cost a correct build a minute.** The local runtime keeps a registry of which running instance owns each Worker name, in the configuration directory, so that instances started side by side can find each other, and its explorer forwards a scheduled invocation to the owner. An instance that is killed does not take itself out: it stays the owner until it has missed its heartbeat for 90 seconds. The harness kills instances on purpose and starts the same Worker again at once. In the first grade that used the clock end to end, a build was killed at 10:39:54, another started at 10:40:20, and the fire at 10:41:00 was forwarded to the dead one. The trigger's handler was what that build relied on to catch up after a rollback, and it caught up at 10:42:00 where it would have at 10:41:00; a limit of two minutes was met with twenty seconds to spare, by a build with nothing wrong with it. Every instance the harness serves now gets a registry of its own (`CLOUDFLARE_DEV_REGISTRY_PATH`), so the instance asked is the owner. A fire that does not end `ok` is counted, and the result says what the runtime answered.

What it does not do. The platform takes up to fifteen minutes to start firing a trigger a deploy has just added or changed; here it fires from the first minute, so a design that needs its trigger in the first minute after a deploy is not caught. A handler that fails is not run again. The clock does not wait for a handler that is still running when the next minute comes. Where both a day of the month and a day of the week are given the trigger is taken to fire on either, which is cron's rule and is not stated in the platform's documentation. And how many runs land in a stage depends on where the minutes fall: a stage of twenty seconds sees one run or none.

One existing build is affected. `preview-safe-orders` declares `0 3 * * *`, which now fires if a grade is in progress at 03:00 UTC, and did not before.

---

### The meter's ceiling, and a second witness

The spans are the meter, and the meter turned out to have a ceiling. The local runtime hands an invocation's span events over when the invocation yields to the event loop. Between yields it buffers them, and past about 4.2 MB it drops the rest of that stretch without a marker. A storage span costs about 1 KB plus the length of its SQL, so one synchronous loop of Durable Object `sql.exec` calls is recorded up to a point that depends only on the statement text:

| Statement length | Statements in the loop | Recorded |
| ---: | ---: | ---: |
| 46 characters | 12,000 | 3,829 |
| 251 | 12,000 | 3,227 |
| 1,051 | 12,000 | 2,001 |
| 4,051 | 12,000 | 828 |

The same loop with an `await` every hundred statements is recorded in full. Only synchronous APIs can run that long without yielding, which in practice means Durable Object storage: a totals table rewritten in one `transactionSync`, a log replayed in a constructor. Those are also the largest writes an app makes. The request still succeeds and the response gives nothing away; the bill is short by everything after the cut.

Two things are done about it ([packages/core/src/span-ceiling.ts](packages/core/src/span-ceiling.ts), [packages/eval-harness/src/sqlite-witness.ts](packages/eval-harness/src/sqlite-witness.ts)):

- **It is detected.** An invocation whose recorded storage events come to nine tenths of the buffer is reported as having reached the ceiling (`usage.ceiling`), with a warning on the result and a note on the bill.
- **SQLite is asked.** Every Durable Object's connection keeps a count of the rows it has changed, `total_changes()`, and the Local Explorer can run a query on a live object. When an invocation is at the ceiling the harness asks each SQLite-backed object for its count, compares the sum with what the spans account for, and adds the difference to the invocations that were cut off, at the point each record stops, so the rows land in the phase or the timer run they belong to. The statement list of the result shows them as `-- rows SQLite changed that the runtime recorded no span for`.

The two counts are not in the same unit, which decides how the comparison is made. `total_changes()` counts table rows. A span's rows written is what is billed: it also counts an entry in every index an insert or update touches, and the rows of a schema change. Measured statement by statement:

| Statement (table with a text primary key, an index and a partial index) | Rows written, billed | `total_changes()` |
| --- | ---: | ---: |
| `CREATE TABLE`, `CREATE INDEX` | 3, 1 | 0 |
| `INSERT` one row | 3 or 4 | 1 |
| `INSERT … ON CONFLICT DO UPDATE`, row exists | 2 | 1 |
| `INSERT OR IGNORE`, row exists | 0 | 0 |
| `UPDATE` six rows, indexed column | 12 | 6 |
| `DELETE` n rows | n | n |
| `storage.put` of five keys | one span, counted as 1 | 5 |
| An alarm firing | no span | 1 |

Subtracting one total from the other would be wrong in the unsafe direction: a log with a unique index, written once per request, records two rows where SQLite counts one, and enough of those hide a dropped loop completely. So each recorded span is first turned into the most table rows it can stand for (one for a single-row insert, rows written divided by one plus the table's full indexes for a multi-row insert, zero for a schema change, rows written otherwise), and only what SQLite changed beyond that is treated as dropped. Dropped rows are billed at one each.

That makes the correction a floor, and it is described as one wherever it appears. Index entries written by the dropped statements are not in it. The count restarts when an object is evicted, which can only lower it. With more than 200 objects the harness does not ask them all, and says the writes are a lower bound instead. Asking has a side effect, starting an object that had been evicted, so SQLite is asked only when an invocation is at the ceiling or the app uses key-value `put` and `delete`, whose spans do not say how many keys they wrote; in that second case a difference is reported and nothing is added, because there is no invocation to say the rows belong to. The explorer's own calls, and anything a constructor did because of them, are removed from the measurement.

Two calibration solutions hold this in place, because a meter that has started to miss part of a bill does not fail anything by itself. `sync-fold` is the reference with its log folded into a row per customer by the request that crosses every 4,000th batch: 10,000 statements in one transaction, twice in the metered batches. Its spans account for 28,078 of the 41,041 rows SQLite changed; with the other 12,963 added it measures 4 rows a batch and 1.39 times the reference, and it is declared to measure between 1.3 and 1.5. `minute-save` does the same work in an alarm and is declared to measure 4 to 6 times the reference with the finding `timer-work`; it measures 4.88. If either part of the measurement stops working, `eval calibrate` fails.

---

### Limits production enforces and a laptop does not

An app is graded in workerd on the machine running the benchmark. An app that passes there and fails on Cloudflare has not passed, so which of the platform's limits hold locally was measured, one request at a time (workerd 1.20261203.1, miniflare 5.20261203.0-beta):

| Limit (Workers Paid) | Locally |
| --- | --- |
| 100 bound parameters in a D1 or Durable Object SQL statement | enforced: `too many SQL variables` at 150 |
| 100 KB SQL statement | enforced: `statement too long` at 150 KB |
| Durable Object row size | enforced: 3 MB accepted, 9 MB refused |
| 100 messages or 256 KB in a `sendBatch`, 128 KB in a message | enforced |
| KV key 512 bytes, metadata 1,024 bytes, value 25 MiB | enforced |
| **1,000 D1 queries in one invocation** | **not enforced: 10,500 answered** |
| **1,000 KV operations in one invocation** | **not enforced: 1,200 answered** |
| **10,000 subrequests in one invocation** | **not enforced: 10,500 answered** |
| 2 MB D1 row | not enforced (3 MB accepted), and not visible in spans |

The three in bold are what a loop runs into: a query per customer in an invoice run, a KV read per item in a list. They are counts, and the runtime's spans record every binding call with the invocation it was made from, so they can be checked after the fact ([packages/core/src/platform-limits.ts](packages/core/src/platform-limits.ts)). Every metered result now carries `usage.limits` (the most any one invocation did against each limit) and a required check, `platform-limits`:

```
10,001 D1 queries in one invocation in GET /v1/invoices/2026-11; the limit is 1,000.
Further queries in the invocation fail. A db.batch() call counts as one query.
The local runtime does not enforce this (https://developers.cloudflare.com/d1/platform/limits/)
```

An invocation is a Worker handling one event (a request, a queue batch, a scheduled run, an entrypoint call) or a Durable Object handling one request or alarm, and each has its own budget: a Worker that calls three objects which run 600 queries each has made three subrequests and no invocation has run more than 600. A `db.batch()` is one query, as the limit counts it. A Workflows engine's own calls are left out. Each limit cites the page it was read from and the date.

One calibration solution holds the check in place. `invoice-per-customer` is the passing D1 solution with its invoice built the way a first draft builds it, a query per customer. Its answers are right, its bill is the same $119, and it fails exactly one check, with the text above: 10,001 queries, and so 10,001 subrequests, in the invocation that serves the invoice. The seven references all pass the check (`eval verify-reference`): the most any of them does in one invocation is 20 D1 queries, 10 KV operations and 50 subrequests.

**A record with a gap.** The audit counts what the runtime recorded, and the runtime does not record every invocation whole. One alarm was made to call other Durable Objects, a different number at a time, and the record read afterwards (workerd 1.20261203.1):

| Calls made by the one alarm | Calls recorded | The alarm's own span | Spans left naming a parent that is not there |
| --- | ---: | --- | ---: |
| 3,000, one after another | 3,000 | recorded | 0 |
| 6,000, one after another | 6,000 | recorded | 0 |
| 2,500, 200 at a time | 2,500 | recorded | 0 |
| 2,700, 200 at a time | 2,599 | missing | 2,884 |
| 3,000, 50 at a time | 2,549 | missing | 2,617 |
| 3,000, 1,000 at a time | 2,827 | missing | 3,001 |
| 12,000, 200 at a time | 2,599 | missing | 2,884 |
| 3,000 at once | 3,000 | recorded | 0 |
| 6,000 at once | 2,827 | missing | 6,001 |
| 9,000 at once | 0 | missing | 13,041 |
| 12,000 at once | 0 | missing | 31,041 |

Calls made one after another are all there. Calls made a batch at a time are there up to somewhere between 2,500 and 2,900, and past that the rest are missing and so is the span of the alarm that made them. Issued all at once in large enough numbers, nothing of the caller's side is left, only what the objects it called recorded about themselves. Why the record stops where it does was not established; it is not [the meter's ceiling](#the-meters-ceiling-and-a-second-witness) in any simple way, since 3,000 calls issued at once were recorded whole and 2,700 issued 200 at a time were not. The response gives nothing away in any of these cases.

The audit used to treat a span with no recorded parent as an invocation of its own, so an alarm that had called 12,000 objects was reported as thousands of invocations making a call or two each, and passed with one or two subrequests as its worst. Now a span that names a missing parent is counted for a stand-in for that parent, which puts calls made together back in one count: the alarm that made 12,000 calls 200 at a time now reads "at least 2,599 subrequests", in "an invocation whose own span was not recorded". The audit reports the gap (`usage.limits.incomplete`: how many such spans, in how many traces, the most in one trace, the largest count under one missing parent), the check's detail says the counts for those invocations are floors, and a result with a thousand such spans in one trace carries a warning. A kill or a stop leaves a few in each trace it cuts short (169 in 24 traces for the ledger reference, whose upgrade stage ends in both, and never more than 8 in one), which is why the warning has a threshold.

What that buys is limited, and the limit is arithmetic. A floor can show that a limit was passed: 1,200 D1 queries under one missing parent fail the check as 1,200 under a recorded one do (in a unit test; no real app has done it). It cannot show a limit was kept, and for subrequests it cannot show one was passed either, because the limit is 10,000 and the record of a batched caller stops below 3,000. So an app whose alarm calls 11,000 objects in batches of 200 does something production would stop, and the most this harness can say is that it could not see. It now says that. The ledger's `all-at-once` solution [is that case](#task-a-ledger-that-outgrew-one-object).

Found on the way, and not fixed because nothing local can fix it: the runtime records `sendBatch` as one span with no message count, and the consumer's span has none either, so a batch of 100 messages is metered as one. A result from an app whose build calls `sendBatch` says that its queue operations are a lower bound.

---

### Peak traffic: what one object can take

The limits above are per invocation. The ones that decide whether a design can run at all are per instance, and per second:

| Instance | Limit | Past it | Read from (2026-12-09) |
| --- | ---: | --- | --- |
| One Durable Object | about 1,000 requests a second (a soft limit: it runs one request at a time) | it falls behind and callers get overload errors | [Durable Objects limits](https://developers.cloudflare.com/durable-objects/platform/limits/) |
| One D1 database | 1,000 queries a second at a millisecond each, fewer for writes | queries queue, then fail as overloaded | [D1 limits](https://developers.cloudflare.com/d1/platform/limits/) |
| One KV key | 1 write a second | 429 | [KV writes](https://developers.cloudflare.com/kv/api/write-key-value-pairs/) |
| One queue | 5,000 messages a second | `send()` throws | [Queues limits](https://developers.cloudflare.com/queues/platform/limits/) |

None of this shows locally, where the whole app is one process answering a few hundred requests a second. None of it shows in a bill either: sending every request of a 20,000-a-second peak to one Durable Object is the cheapest design there is, passes every functional test, and cannot run. So a task can state its peaks (`scale.peaks`, rendered into the brief as "Peak traffic" with the rates and no mention of any limit), and a required check, `peak-throughput`, holds the app to them ([packages/core/src/peak-throughput.ts](packages/core/src/peak-throughput.ts)).

A laptop cannot be driven at 20,000 requests a second, and does not need to be. The grader runs each peak's traffic at three small shares of its rates (one, two and four hundredths) in real time, marking each stretch with `ctx.meter.peak(id, fraction)`. The spans say how many requests each object, database, key and queue was sent in each stretch. The question is what that comes to at the whole peak, and the answer depends on what kind of work it is.

Some work is done for every request: a call to a shard for every claim. Twice the traffic, twice the calls. Some levels off: a shard that asks its allocator whether units have come back, and remembers the answer for a second, asks once a second however many claims it gets. A cache refreshed once a second does the same, and so do requests collected for a few milliseconds and sent as one. A straight line through two measurements cannot tell these apart and gets the second kind badly wrong. Sixty-four shards each asking at most once a second send 48 calls a second at 1% of the peak and 59 at 4%; a line through those says 400 at the peak, and it is 64. With 256 shards the line says 2,800 and fails a design that would send 256. The first version of this check drew that line.

So what is fitted is both kinds at once: a rate of `m·f + V·f/(K + f)` at share `f` of the peak, where `m` is what every request causes, `V` is the level the rest settles at and `K` is how soon it gets there. The second term is exactly what "at most once every T seconds, when asked" comes to under steady arrivals. Three shares are enough to tell a line from a curve.

| Design, at a 20,000-a-second peak | Really, at the peak | Estimate | At least |
| --- | ---: | ---: | ---: |
| One object sent every claim | 20,000 | 20,000 | 8,754 |
| One object read on every one of 5,000 availability reads a second | 5,000 | 5,000 | 1,414 |
| 64 shards, one of them | 313 | 313 | 25 |
| 16 shards, one of them | 1,250 | 1,250 | 187 |
| 4 shards, one of them | 5,000 | 5,000 | 1,416 |
| One object asked by 64 shards, each at most once a second | 64 | 63 | 58 |
| The same with 256 shards | 253 | 256 | 238 |
| The same with 4,000 shards | 3,333 | 3,395 | 2,818 |
| One object sent claims collected for 1 ms at a time | 952 | 924 | 911 |

(Worked from the counts each design gives in three 20-second stretches, with nothing else going on.)

"Estimate" is what a result shows. "At least" is what the verdict uses, and it is deliberately the kindest reading there is. Each count is read as a range, and the figure is the least the rate at the peak can be over every `m`, `V` and `K` that pass through all the ranges. That includes the case where growth that looks proportional up to 4% of the peak levels off somewhere above it, which no measurement at these shares can rule out: the last row of the table with a shorter window bends less and less at 4% and still levels off above it. The counts only bound how soon that could happen. So one hot object fails by a wide margin, a design that levels off is read as what it is, and a design a few times over a limit that could be rescued by something unseen gets the benefit of the doubt, with the result saying so: `busiest Durable Object about 1,250 requests/s of 1,000 (over if it goes on growing as measured; not failed, because up to 4% of the peak the counts cannot rule out that it levels off, at no fewer than 187)`. A required check must not turn on a mechanism the measurement could not have seen.

How wide a count's range is depends on why counts vary. Requests spread over instances by a hash land unevenly, so an instance that gets a small share of what was counted is uncertain by about twice the square root of its count. An instance that gets everything is not; paced traffic sends the same number every time. Every count is allowed one event at the edges of a stretch and two in a hundred for requests in flight. A stretch that could not be sent as fast as intended is recorded at the share it reached.

```
At the peak (20,000 claims a second for one drop) one Durable Object (3f9a12c4…) would be sent
about 20,000 requests a second, and no fewer than 8,754 however the counts are read and wherever
above the measured rates it might level off (measured 200 at 1% of the peak, 400 at 2% of the
peak, 800 at 4% of the peak); the limit is 1,000. A soft limit and not a promise: an object runs
one request at a time, so what it sustains depends on what each request does. Past it the object
falls behind and its callers get overload errors.
(https://developers.cloudflare.com/durable-objects/platform/limits/)
```

Things per request are not held against an app: an object per order or a KV key per session is sent one request at any traffic, and reads as that.

**What the runtime does not say.** Counting per object needs every call to name its object. The local runtime names it for calls made from a Worker. For a call from one object to another it may not, and how the app is written decides: in a sharded design the first call from each shard to the allocator was named and the 3,295 after it were not; in this repository's own solution to the ledger task all 11,209 calls from account objects to the old ledger were named; in a session's build of the same design, one of 11,207 was. What in the code decides it was not found. Calls made from an alarm carry no object id at all.

The audit places a call with no name in one of two ways. *By what it called:* the record keeps the method an RPC call asked for, and when the run is over the harness asks the runtime which classes have exactly one object ([`readLoneObjects`](packages/eval-harness/src/sqlite-witness.ts)). If every named call of a method went to one object and that object is the only one of its class, the unnamed calls of that method went there too, since the class has nowhere else to send them. *Through its caller:* a call is traced to the object that made it (the nearest call above it in the trace), and if that object has only ever been seen calling one other, that is where it went. On the sharded design the second rule placed the 3,295 unnamed calls on the one object the shards all call.

The first rule exists because of a pass that was wrong. Pilot 10 (below, under the ledger task) had one build that moves an account only when a request asks for it, which leaves the old single object in the path of every account not yet used: half of the traffic as a peak begins. The calibration solution with that design fails this check, at about 7,500 requests a second into one object. The session's build passed with a score of 100, because all but one of its calls to the old object were recorded without a name, each account object made one call and so had never been seen calling anything, and the audit held 7,500 calls a second against nothing. With the listing, the same build fails with the same figures as the calibration solution (measured 75, 150 and 300 a second at 1%, 2% and 4%; about 7,500 at the peak, no fewer than 2,646).

What still cannot be placed: a call from an alarm, a `fetch` (every class answers it), a method that no named call was seen for, and a method answered by a class with several objects when the caller has been seen calling more than one thing. Those are counted, reported as one rate and held against nothing, because spread over many objects they are no fault. When that rate alone would put one object over its limit, the check's detail says so, and so does the result: a warning that the pass does not show no object is over its limit (`peakUnplaced`). Reports list every cell that carries a measurement warning under "What the measurements leave open", with how the cell was graded, so that a pass with a hole in it is not read as a pass. The first rule is wrong only for an app in which two classes share a method name, one of them a single object, and the other is never named answering it. Asking for the listing starts up to ten objects per class (the runtime asks each object it lists for its name); it is asked only when a peak was run and some call was recorded without a name, and after the record has been read.

D1 spans do not say which database and queue spans do not say which queue, so those are spread evenly over the databases and queues the build declares, which is the reading kindest to the app.

What it does not cover: the estimate assumes one of two simple shapes (all of it levelling off, or a levelled part plus a part per request), and a mix of several mechanisms can sit between them; the verdict does not depend on that choice. A cache held in Worker memory is one isolate locally and many in production, so a design that leans on one is measured at its best; WebSocket messages to an object are not requests in the spans; `sendBatch` is one span whatever it carries. And the limits are the documented ones. An object whose requests each take 5 ms is in trouble at 200 a second, and nothing here measures that.

[test/peak-throughput.test.ts](test/peak-throughput.test.ts) covers the arithmetic and the attribution on synthetic spans: one object, 64 shards and an allocator on a clock, 2 shards (failed) and 16 (not failed, and said to be over on the plain reading), 256 shards that each ask one object at most once a second, objects and keys per request, KV written per request and once and twice a second, D1 with 1, 4 and 32 databases, calls with no name with one and with two possible targets, and calls placed by their method: with and without the listing, with an object that is one of several, with a method two objects answer, and with a method nothing was seen answering.

---

### Killed without warning: the crash stage

A restart is a polite test of durability. The harness stops the app, which gets its signal, finishes what it was doing and has seconds of quiet before it is started again. A design that answers a request and saves a moment later passes it every time, and loses data on any host that fails, which is the case durability is for.

So `afterRestart` is given a second thing it can do: `ctx.crash()` ([packages/eval-harness/src/runner.ts](packages/eval-harness/src/runner.ts)). It sends SIGKILL to the app's whole process group (the server and the runtime under it) with requests in flight, waits for the port and the storage files to be released, starts the app again over the same local state and resolves with its new address. Nothing gets to flush. A grader uses it to ask the one question a restart cannot: is what the app said it had done, done?

`usage-metering` asks it like this. It sends 600 batches eight at a time into a month of their own, and kills the app once 150 have been acknowledged. Then:

- **`crash-acknowledged-kept`** (weight 4). Before anything is sent again, every customer's total is read. Each must lie between the sum of the batches that were acknowledged and the sum of everything that was sent, because a batch cut off mid-request may have been counted or not. Then every batch is sent again, and each one acknowledged before the kill must be refused as a duplicate. A total below the floor is a batch the gateway was told was safe and is gone; an acknowledged batch accepted a second time is one whose id was lost while its units may not have been.
- **`crash-resend-exact`** (weight 3). After the resend the totals are exactly the 600 batches, once each.

The second check alone would pass almost anything: resending is what repairs the loss. The first is the one that matters, because a gateway does not resend what was acknowledged.

The calibration solution for it is `ack-then-save`: the reference's ledger, answering first and writing every batch of the last second in one row from an alarm. It is right in every answer, passes all four restart checks, and at $19 a month is cheaper than the reference. Killed with 150 batches acknowledged it fails `crash-acknowledged-kept` and nothing else. `memory-only`, which already failed the restart checks, fails it too. The reference was killed three times in a row while this was built and lost nothing.

What it does not do: the kill lands between requests of the grader's choosing, not at a chosen point inside the app, so a window of a millisecond is hit by luck and a window of a second is hit reliably. It is one kill, of the whole app; a single object evicted while the rest goes on is not simulated.

---

### Served as built, or failed for it

The app under test is served from its built output: `vite preview` runs what `cf build` produced. When that could not be served the harness fell back to `cf dev` with a warning, so that a build the harness's own tooling had trouble with was still graded. The twelfth session of [pilot 11](#task-a-ledger-that-outgrew-one-object) showed what that hides.

Its Worker's entry module exports a constant beside its Durable Object class: `export { Ledger, LEDGER } from "./ledger.ts"`, where `LEDGER` is the string `"ledger"`. Four things in the toolchain touch that build, and three say it is fine:

| | What it says |
| --- | --- |
| `cf build` | builds |
| `cf deploy --prebuilt --dry-run`, the harness's audit | passes |
| `cf dev` | serves it; the session tested against a dev server and found nothing wrong |
| the built Worker, started | `service core:user:points-ledger: Uncaught TypeError: Incorrect type for map entry 'LEDGER': the provided value is not of type 'function or ExportedHandler'.` |

The runtime takes every named export of the entry module for an entrypoint, and a string is not one. `cf dev` does not load the module that way, so the session that wrote it never saw the error, and neither would any session that tests as the others did: every pilot session that served its build through `cf` did so with `cf dev`. The runtime that refuses it is the one production runs. Whether a deploy would be refused or would fail on its first request was not tried, because nothing here deploys; that the build as deployed does not start is as far as this goes (cf 1.0.0-rc.9, workerd 1.20261203.1).

So the fallback is now a failed check and not a warning: `built-output-starts`, required, weight 3, with the runtime's own line as its detail ([packages/eval-harness/src/runner.ts](packages/eval-harness/src/runner.ts)). Everything else is still graded against `cf dev`, so the result says what the build would have scored had it started. This one: every other required check passed, 97.8, `partial`. An early exit of the server also reports the runtime's reason now (`whyServerStopped`), where it reported the last 1,500 characters of output, which need not hold it.

**A server that outlived its kill.** The same build ended its first grading with no result at all, and that was the harness's doing. [The crash stage](#killed-without-warning-the-crash-stage) kills the app's process group. That was enough while every app was served from built output, where the runtime is the harness's own child. `cf dev` does not run the dev server: it starts the framework's (`Delegating to vite`), and starts it detached, as the leader of a process group of its own (read from cf 1.0.0-rc.9: `detached: process.platform !== "win32"`). A SIGTERM `cf` passes on. A SIGKILL cannot be passed on by anything, so the kill took `cf` and left Vite, and the runtime under it, serving. The next start found them ("Found another Vite dev process for this project at http://127.0.0.1:59956/ (PID 75398)"), and the grade threw when the state directory, still in use, could not be removed.

Now the harness reads the process table before it signals and signals every descendant of the server it started, whatever group it is in ([packages/eval-harness/src/process-tree.ts](packages/eval-harness/src/process-tree.ts)); a state directory that will not go at the end of a grade is retried and then left, since the result is already made. Graded again with that, the same cell was killed twice under `cf dev`, started again each time, and produced its result. A test starts a process that starts a detached child, kills the group, finds the child alive, and then ends both through the tree.

What this does not do: the check exists only where the fallback does, so a build whose built output starts and then misbehaves in some way `cf dev` would not is graded as built, which is right, and a build that only fails under `cf dev` is never seen under it. And the numbers of a result that failed this check were measured on the dev server, which the result's warnings say.

---

### Deployed over a live service: the upgrade stage

Every task above starts from an empty Worker, and most work on a platform does not. It is a change to something that is running, and what that adds is not more code to write. It is the data that is already there: in a shape the old code chose, read by requests that do not stop while it is moved.

A task can now have a predecessor ([packages/eval-harness/src/types.ts](packages/eval-harness/src/types.ts)): the app that is live before the candidate is deployed. For such a task the runner does what a deploy does ([packages/eval-harness/src/runner.ts](packages/eval-harness/src/runner.ts)):

1. **Runs the service as it is today.** The predecessor's project is copied beside the workspace, built with `cf build` and served. The task's `load` puts data in through the predecessor's own API and checks every answer; what it returns is what the grader knows about that data, and reaches every later stage as `ctx.inherited`.
2. **Replaces it.** The predecessor is stopped the way a deploy replaces a version, asked to and given time to write. Its local state becomes the candidate's, replacing whatever a session's own testing left there: a deploy finds production's data and nothing else.
3. **Asks the first questions before anything is measured.** `afterUpgrade` gets the candidate the first time it serves over that state, and `ctx.crash()` with it. This is where a grader asks whether what was there is still there, whether the first requests are answered, and whether being killed part-way through whatever the app does with the old data loses any of it.
4. **Then grades as usual**: `grade`, metered, and `afterRestart`.

The predecessor is usually the task's starter as well, so the agent is handed the live service's source and nothing else about it. A predecessor that does not build, serve or load is the benchmark's failure and throws: nothing has been learned about the candidate. Its source is part of the baseline's fingerprint, since the data a reference is deployed over is part of its workload; tasks without one hash exactly as before.

What "the same data" means locally was measured before it was relied on (cf 1.0.0-rc.9, workerd 1.20261203.1), with a Worker whose one Durable Object counts its requests:

| Deployed over the counter's state | The count continues? |
| --- | --- |
| New code, built in another directory, with the same Worker name and class name | yes |
| The class renamed, with `durableObject({ state: "renamed", renamedTo })` left under the old name in `cloudflare.config.ts` | no: the new name starts from nothing |
| An alarm set, the app killed before it fires, started again, and its object never called | the alarm fires |

The runtime's own record of what the app did (the spans the [meter](#measured-usage-metering-from-runtime-spans) reads) is kept in the same directory, and it was measured too: 39 spans after five requests, 40 after a stop and a start, 64 after three more requests, 65 after a kill and a start. So the predecessor's record would come with its data. It is left behind when the state is copied, and the candidate's record starts with the first request the candidate answers. The bill still counts only its own stretches, but [`platform-limits`](#limits-production-enforces-and-a-laptop-does-not) reads every invocation from that first request on, which is where an app that does something with all of the old data at once does it.

The record was first started the other way, by clearing it once the candidate answered, and that was wrong in two ways that a passing suite did not show. The harness learns that an app is serving from a request the app answers, and an app may begin work on that request: three of the eight builds from a pilot of the ledger task start moving every account on the first request of any kind, in one alarm that keeps going for five or ten seconds at a stretch. Measured on one of them (five seconds), over 11,000 accounts, with the clear sent the moment that first answer arrived:

| | Clear returned | 51 first reads, slowest | Spans in the record afterwards |
| --- | ---: | ---: | ---: |
| Record cleared after the first answer (twice) | 9.3 s, 8.5 s later | 26 ms, 23 ms | 311 |
| No clear: the record left behind with the old state (twice) | | 5,269 ms, 5,254 ms | about 150,400 |

The runtime was busy with the move, the clear waited its turn, and when it ran it removed the record of the move. So `platform-limits` was reading a run with the app's largest invocations taken out, and reported two subrequests as the most any invocation of that build made. And because the harness waited for the clear, the grader's first requests were sent after the move was over. The first check of the upgrade stage asks whether the first customers after a deploy are answered in time, and for these builds it had been asking about nine seconds late. Graded again with the stage corrected, their slowest first answers went from 12, 15 and 22 ms to 5.2, 9.6 and 9.9 seconds, where the brief allows 5, and they no longer pass; graded twice more, they gave 5.2 and 5.2, 9.7 and 9.3, 9.8 and 12.7. That is the alarm's own stretch each time, and the reason is the machine as much as the build: while such an alarm runs the local runtime answers nothing. A request the Worker refuses without calling anything, and the runtime's own explorer, wait exactly as long as a read does (5.2 s sent with the first request, 2.7 s sent two and a half seconds in). The local runtime is one thread; on Cloudflare one object's alarm does not hold up a Worker. So these three stopped passing a check they had been passing by accident. Whether the check should fail them for it is [the next section](#one-thread-when-the-local-runtime-answers-nothing). With only the stage corrected, the reference and all eight calibration solutions kept their verdicts (`eval calibrate`, `eval verify-reference`).

Local state is kept by Worker name and class name, and the rename that production honours is not carried out by the local runtime. A candidate that renames a class correctly would lose its data here and be failed for it, so the brief of a task with a predecessor says so in as many words: keep the Worker's name, and keep the name of any class whose data is still needed.

What the stage does not do: the old version stops before the new one starts, so two versions never serve at once, which a gradual rollout does for minutes. Only Durable Object state has been exercised; D1, KV and R2 state are in the same directory and would be carried the same way, and no task has asked. And the kill in `afterUpgrade` is the crash stage's kill, with its limit: it lands between requests of the grader's choosing.

---

### Taken back: the rollback stage

A deploy is judged twice: once on whether it works, and once, on the day something looks wrong, on whether it can be undone. The second question is put to the new build and answered by the old one. A rollback runs yesterday's code over today's data, and nothing is converted on the way, because the old code was finished before the new shape existed. Whether it can still read an account is decided entirely by what the new code wrote there.

The upgrade stage cannot see any of this. A candidate that rewrites every row it finds into a better shape passes it, and has made a deploy that cannot be taken back.

So a task with a predecessor can also declare `rollback` ([packages/eval-harness/src/types.ts](packages/eval-harness/src/types.ts)). For such a task the runner keeps the predecessor's built project, and after `afterRestart` it does this ([packages/eval-harness/src/runner.ts](packages/eval-harness/src/runner.ts)):

1. **Asks whether the platform would roll the deploy back at all** (`rollback-allowed`, weight 3). On Cloudflare a deploy that adds or removes a Durable Object class is applied at once and for good, and no version from before it can be rolled back to. The runner compares the classes the two built configurations declare (`durableObjectClassChanges` in [packages/core/src/built-config.ts](packages/core/src/built-config.ts): a class added, a class removed, a class given another storage backend). A candidate that changes any is failed here, and the two stages below are reported as failed and not run: there is no rollback to test.
2. **Serves the candidate once more**, for the grader's `before`, which leaves whatever it wants in flight. Then the candidate is killed, with no request to stop and no time to finish. A rollback does not wait for the version it replaces.
3. **Serves the predecessor over the candidate's state** (`back`). The state is copied into the predecessor's project the way the upgrade stage copied it out: everything but the runtime's own record.
4. **Serves the candidate again over what the predecessor left** (`forward`).

A stage that cannot be served, or whose checks throw, is one failed check of weight 3 (`before-rollback-serves`, `rollback-serves`, `rollforward-serves`), as in the other stages, and each has `ctx.crash()`. What a grader carries from one stage to the next (which accounts, which awards, when it last saw the candidate alive) is returned by each stage and handed to the one after it.

The stage is the last that uses production's data. The bill and `platform-limits` are read before it starts, so nothing the predecessor does while it is back, and nothing the candidate does to catch up afterwards, is in anybody's measurements.

**When it begins is the grader's to say.** The predecessor has no scheduled handler of the candidate's, so a trigger that falls while it is back is fired at nothing, and whether one falls there depends on where the minute boundary is in the half minute the candidate is away. Left to when a grade happened to be started, that is a coin, and not a fair one: a grade that waits on the minute lasts a whole number of minutes, so grades run one after another all begin the stage at the same second. A build whose behaviour turns on a missed trigger was passed or failed by the time of day ([one was](#task-a-deploy-that-can-be-taken-back)). So the grader's `before` decides it. It is given the candidate serving, can wait for the second it wants the rollback to begin at, and says in its checks what fell in the gap.

What it does not do. The candidate stops before the predecessor starts, so the two never serve at once; a real rollback moves traffic in seconds and for those seconds both do. `rollback-allowed` is one rule of the platform's, read from configuration: a rollback also leaves every other resource as the new version left it (a D1 schema, a KV key, a queue's messages), and only Durable Object state has been exercised. It is one rollback and one deploy after it. One task uses it: [a deploy that can be taken back](#task-a-deploy-that-can-be-taken-back).

---

### One thread: when the local runtime answers nothing

Locally the Worker and every Durable Object run on one thread. On Cloudflare an object's work occupies that object. Most of the time the difference shows only as speed, and the harness already allows for it in one place: [paced traffic is bounded](#work-on-a-timer-measured-at-the-tasks-own-pace) because the local trace store can hold the thread for seconds. The upgrade stage found a case where it decides a verdict.

One build of the ledger task starts moving accounts on its first request, from an alarm that hands them to other objects a hundred at a time for five seconds before it sets itself again. While that alarm ran over 11,000 accounts, four requests were sent together every half second: one the Worker answers without calling an object, one it refuses as not found, the runtime's own explorer asked for `SELECT 1`, and a read of an account.

| Sent, after the first request | `/_health` | A 404 from the Worker | The runtime's explorer | A read |
| --- | ---: | ---: | ---: | ---: |
| at once | 5,209 ms | 5,209 ms | 5,207 ms | 5,211 ms |
| 1.0 s | 4,205 | 4,205 | 4,203 | 4,206 |
| 2.5 s | 2,700 | 2,700 | 2,698 | 2,701 |
| 4.5 s | 691 | 691 | 690 | 692 |
| 5.0 s | 189 | 190 | 188 | 189 |
| 5.5 s, the alarm having started again | 3,124 | 3,123 | 3,123 | 3,124 |

Everything is answered at the same moment, which is when the alarm lets go. The read was not slow. Nothing was answered, including a question that involves none of the app's code. That an alarm on Cloudflare would not hold up a Worker is how the platform is documented; it was not measured, because nothing in this benchmark runs on Cloudflare.

The task's contract says every request is answered within five seconds, and the first check of its upgrade stage timed the first reads after the deploy against that. By the clock this build fails it at 5.2 seconds, three times out of three, for a reason that is the laptop's. So a grader can now ask how long the runtime answered nothing ([packages/eval-harness/src/runtime-watch.ts](packages/eval-harness/src/runtime-watch.ts)): while its timed requests are out, the explorer is asked `SELECT 1`, one question at a time and up to ten a second, and any stretch in which the question went more than a quarter of a second without an answer is silence. (One at a time because the first version asked every tenth of a second regardless, and through a silence of 44 seconds it came back having measured none.) The ledger's check takes the silence that fell inside a request off that request's time and holds what is left to the five seconds:

```
51 accounts read at once, 10 of them by an id in the other case: all exact; slowest answer 5228 ms, 5228 ms of it with the local runtime answering nothing at all, which is not counted
```

The time by the clock is kept as a second check, `upg-first-reads-prompt`, which is advisory: in every result and every report, in no verdict and no score.

It errs on the app's side, and the error is known. A build that works through the old data inside the one object every request needs would hold up its first customers on Cloudflare too. It keeps the local thread in the same way and is excused in the same way: on one thread, a request that would have waited for a busy object and a request that would not have waited at all both simply start late, and from outside they are the same request. What is left for that build is the advisory check, which fails for both. Where there is no explorer to ask, nothing is known and nothing is excused.

Graded this way, all eight builds of the ledger's pilot pass the check. Five answer their first reads in 0.2 to 1.0 seconds. The three whose alarm runs for five or ten seconds answer in 5.2, 10.0 and 12.7 seconds by the clock, every millisecond of it silence, and fail the advisory check and nothing else.

The calibration solution `all-at-once` is the same case at its limit: one invocation that sends all 11,372 accounts to their new homes, and a runtime that answers nothing for about forty seconds while it does. It used to fail the first reads, which made the suite look as if it caught that design. What would stop it in production is the limit of 10,000 subrequests in an invocation, which [this harness cannot see](#limits-production-enforces-and-a-laptop-does-not). So it is now declared to pass, with two things that must still be recorded: the advisory check failing, and the warning that the record has a gap. A known miss is in the calibration set as a miss.

---

### Graded again: which verdicts hold

A cell can be graded any number of times, because grading works on a copy. Through two pilots that was done by hand, with a script that moved result files aside, and it found two different things. A grader that had changed gave six of twelve builds another verdict, which is what changing it was for. And one build, graded three times in a night by one grader, passed, failed and passed: its verdict was the second of the minute at which the rollback began ([the rollback stage](#taken-back-the-rollback-stage)). One `result.json` shows neither, and the script's file names were the only record of which grader had produced which file.

So grading again is a command, and a result says what it is a result of ([packages/core/src/regrading.ts](packages/core/src/regrading.ts), [packages/eval-harness/src/cells.ts](packages/eval-harness/src/cells.ts)):

```bash
pnpm bench:matrix regrade --work <dir> --dry-run          # the cells the current grader has not graded, and how long they will take
pnpm bench:matrix regrade --work <dir> --budget-min 110   # grade them, one at a time, beginning none that would not finish in time
pnpm bench:matrix regrade --work <dir> --all --until 2    # every cell, until each has two gradings by the current grader
```

- **A result names its grader and its source.** `grader` is the hash a reference baseline is already tied to: the task's grader, its reference, the data a candidate is deployed over, the scale and the rate card. `source` is a hash of the project that was graded, by path and content, leaving out what grading leaves out (installed packages, build output, local state).
- **Nothing is overwritten.** The result being replaced moves, whole, to `gradings/<n>.json`, and what it found (verdict, score, bill, grader, source) travels in the new result's `earlier`. `matrix collect` still yields one result for each cell, the latest, and everything else in a report counts that one.
- **What the session did is not measured again.** How long it ran, what it said, what it cost and whether it ran under its assigned conditions come from the result already there. An excluded cell stays excluded.
- **By default it grades what is stale**: cells whose latest grading was by another grader than this checkout's, or by none on record. Run a second time it has nothing to do. `--all` takes every graded cell, `--until <n>` those with fewer than n gradings by the current grader, and `--only passed|not-passed` and `--cell <text>` narrow either.
- **`--budget-min`** is there because a grade of the rollback task takes nine minutes and whatever waits on the command does not wait for ever. No grading is begun that would not end inside the budget, going by how long that cell's last one took. What is left is reported, and the next run takes it up.
- **A grading that throws leaves the cell as it was.** The command goes on to the next cell and exits 1.

The report has a section for it when any cell has more than one grading. A verdict is the status and the required checks failed, and a cell's gradings compare in one of three ways:

- **Held**: every grading gave the same verdict.
- **Moved**: the verdict differs, and never between two gradings known to be like for like. The grader changed, or the source did, or an older result does not say.
- **Not settled**: the same grader gave the same source two verdicts. Nothing changed between those gradings, so something the grader does not hold still is deciding, and the latest is no more to be believed than the one before it. When the grader that did so is an earlier one, and the grader that graded the cell last has said the same thing each time, the report says that instead: the grader was the fault, and it has been changed.

Cells that held are counted. The others are listed, grading by grading, with the grader and source of each. Bills are compared only between like gradings: the widest difference across a cell's, over their median. A cell whose source differs between gradings is named, because its gradings are of more than one build.

**Run on the two pilots of [the rollback task](#task-a-deploy-that-can-be-taken-back).** Their earlier gradings were adopted first: each result file kept by hand became a grading of its cell, with the grader of the commit it had been graded at. The source's hash could be recorded afterwards only because no file of any workspace had been modified since before its first grading. Twelve of pilot 13's twenty builds had been graded by the current grader that way, by hand, before the command existed. The command found the eight that had not, and graded them in 64 minutes.

- *Pilot 13: 20 builds, 51 gradings by two graders, and 19 held.* The eleven that failed fail again, each on the checks it failed before and no others: six on `rf-cleared-alarm-on-time`, three on the budget, one on `conc-schedule-once` and one on the two checks of what today's build finds after a rollback. Eight that had passed twice pass a third time. The twentieth is the build whose verdict was the time of day: passed, failed, passed under the grader that began the rollback whenever the grade got there, and failed, failed under the one that begins it at a set second. The report has a line for that: not settled by an earlier grader, and the same each time from the grader that graded it last.
- *Pilot 12: 12 builds, 36 gradings by three graders, 6 held and 6 moved.* Every move was at a change of grader: five when `rf-cleared-alarm-on-time` was added and one when its six occurrences were spread over the minute. Its builds have not been graded by the current grader. The next stage changes the grader again, and they will be graded once, by that.
- *Bills repeat to cents.* Across every grading of a build, by whichever grader, the widest difference in pilot 12 is a cent and a half in $51.55. In pilot 13 eighteen builds are within nine cents, and the other two are builds far over the budget: $1.59 in $2,149 and 68 cents in $399.
- *Nothing was found not to be settled by the grader that stands.* That is weaker than it sounds: only one build has two gradings by it. `--all --until 2` is the run that would say, at nine minutes a build.

What it does not do:

- **`grader` covers a task's grader and not the harness around it.** The runner, the meter and the cron clock are not in the hash. Two gradings by different commits of the harness count as like for like when the task's own files are the same.
- **A cell that ran in a container is graded again on the host.** The result keeps the container's record, which describes the session, and the grading it carries was made outside.
- **A changed workspace is seen and not refused.** The command grades whatever is there and the report says the source changed.
- **It does not say which verdict is right.** A cell that is not settled has a grader to be fixed, as the rollback was; the command only makes it visible.

---

### Calibration: solutions with a known verdict

A reference that passes shows a grader can say yes. It does not show that the grader can say no, or that it says yes to a sound design that is not the reference's. A task can carry calibration solutions for that ([packages/eval-harness/src/calibration.ts](packages/eval-harness/src/calibration.ts)): complete solutions, each with the verdict it must get, down to which checks fail.

```bash
pnpm bench:eval calibrate --task usage-metering     # exit 1 if the grader disagrees with a known verdict
```

A solution is written as its difference from the reference: a list of directories laid over a copy of it, in order. What is not the point of the solution (the HTTP layer, the project files) is the reference's and cannot drift. The command grades each one through the same path as an agent's workspace and compares status and failing checks with what was declared; architecture checks are ignored, being evidence and not requirements. A solution that is there for what it costs also declares the bill it must get, as a range of multiples of the reference's, and the findings it must carry: a verdict alone would not notice a meter that had started to miss part of a bill, as long as the bill stayed under the budget. A solution with a fault this machine cannot tell from its own doing declares what must still be recorded about it: the advisory checks that fail and the warnings the measurement carries. A grader change that lets a wasteful design through, or starts failing a sound one, shows up here before it shows up in a model's score. It is also how a budget is placed: between the bill of the dearest design that should pass and the cheapest that should not, both measured.

A solution written this way shares the reference's code, and that is a limit on what it shows. The `lazy-only` solution of the ledger task is the reference with one value changed, and the peak check failed it every time it was run. A session then built the same design in its own words and the check passed it, because the runtime recorded that build's calls between objects differently (see "What the runtime does not say" under the peak audit). Calibration had shown the grader can say no to that design as the reference writes it, and nothing about the design as someone else writes it. Builds from sessions are the only source of that, which is a reason to read a pilot's passes as closely as its failures.

So a build from a session can be kept as a solution. One marked `asBuilt` is not a difference from the reference: the reference's `src` is removed before its layers are laid, so every line that runs is the session's, and the solution records whose build it is and which run it came from. The ledger task has one, `as-built-lazy`: the build the check once passed, with the verdict it should have had. The grader now fails it the way it fails `lazy-only`, and will be seen to if a later change to the audit stops placing that build's calls. A solution of this kind is added when a session's build shows the grader something its own solutions did not, not for every build a pilot produces.

Two smaller additions serve the same purpose. A grader can define `afterRestart(ctx, carry)`: the harness stops the app, starts it again over the same local state and calls it with whatever `grade` returned as `carry`, so "survives a deploy" is tested against a real process restart. And a grader's workload sizes can be exported for its own tests, which run the real grader against an in-process implementation with one fault switched on at a time.

---

### Designs, as measured

When a brief leaves the architecture open, the first question about a result is what was built. Each graded result carries a `design` ([packages/core/src/design.ts](packages/core/src/design.ts)), put together from two things the harness already has: the configuration the build evaluated to, and the runtime spans of the workload.

- **Declared** is every product the build output binds, exports or triggers on: `d1`, `kv`, `r2`, `queue`, `durable-object`, `cron`, `service-binding` and so on. Plain values and secrets are left out.
- **Exercised** is every product the spans show in use at any point in the run. **Workload** is the subset used inside the metered phases, which is what the bill is projected from.
- The **label** is the workload set, for example `d1 + durable-object`, or `worker only`. A product that is declared and never touched does not make it into the label; it is listed as declared and unused, which is how a design that binds one store and serves everything from another reads. A product used only outside the metered phases (a KV read during setup) is exercised and not part of the workload.
- **Per operation**, for each phase: Worker requests, Durable Object requests, rows written, rows read, and KV, R2, queue and Workflow operations. These are the units the bill is made of, before any price is applied.

`matrix report` groups cells by task and label under "Designs, as measured": how many cells chose each design, how many passed, how many went over budget, the median bill and its multiple of the reference, the range of rows written per operation of the task's hot phase, and which model and skills arm chose it. The range is there because the label does not decide the bill. In the calibration set for `usage-metering`, three of the four D1 solutions have the same label and bills of $119, $637 and $111,270.

The fingerprint is read from what ran. It does not parse source, and it cannot be argued with by a comment or a README in the workspace. It says which products carried the workload and in what quantity; it does not say why, and two designs with the same label and the same counts can still differ in ways that matter (what they keep in memory, what happens on restart), which is what the checks are for.

---

### Brief variants: the same task, told less

What a model builds depends on what it was told, and the way to measure that is to change the brief and nothing else. A task can be declared a variant of another (`variantOf` in [packages/core/src/types.ts](packages/core/src/types.ts)). A variant has an id and a brief of its own and nothing else: it is graded by the base task's grader, against the base task's reference and its stored baseline, on the same workload. [test/task-variants.test.ts](test/task-variants.test.ts) fails if a variant's scale, response contract, configuration rules, SLA or budget figure differs from its base's, so when a matrix runs both, a difference in the results is a difference the brief made.

The first variant is `usage-metering-plain`: the [usage-metering](#task-usage-metering-at-a-billion-events-a-month) brief with its "Cost budget" section taken out. The volumes are still in the description, because a design cannot be chosen without them. What is gone is the $200 figure, the table of operations a month, and the paragraph on how the bill is measured and how a timer's work is billed.

- **The bill is still measured and still compared with $200.** The check keeps its id, so the two briefs can be set side by side, and is marked `advisory`: recorded, reported, and not a condition of passing. Nobody is failed on a number they were not given.
- **The agent cannot tell it is in a variant.** The brief carries the base task's name, and the variant's id, which appears in the path of the directory the agent works in, says nothing about what is missing.
- **`matrix report` adds "What the brief changed"** when a matrix holds a task and a variant of it: for each harness, model and skills arm that ran both, how many passed, how many went over budget and the median bill under each brief, and the designs each built. When the task states a peak it also counts the cells with a piece over a limit at it. `--in` may be given more than once, so a variant run in one matrix can be set beside its task run in another; the report then says the two were not run together, because cells that were not interleaved differ by whatever else changed between the runs.

The second is `flash-sale-plain`: the [flash-sale](#task-a-drop-that-sells-out-in-seconds) brief with its "Peak traffic" section taken out (`peakSection: false`). That section repeats the two peaks and then says that they are checked: that the suite counts what each Durable Object, database, key and queue is sent, and that a piece sent more than Cloudflare documents it can take is a failure. It names no limit, and it says there is one. Without it the brief still says, in its description of the traffic, that claims for one drop arrive at 20,000 a second and go on for minutes after it sells out.

This variant differs from the first in what happens to the check. There the figure itself was withheld, so the check became advisory. Here nothing the app is held to is withheld: the rate is in the brief, and an app that cannot take traffic its brief describes has not done what was asked, whether or not the brief said anyone would look. `peak-throughput` stays required, exactly as [`platform-limits`](#limits-production-enforces-and-a-laptop-does-not) is required of every task without any brief mentioning it. What the variant removes is the warning, and what it measures is whether the design is built for the peak without one.

The third is `ledger-migration-plain`: the [ledger-migration](#task-a-ledger-that-outgrew-one-object) brief without its account of the test suite. Two passages go. One is the paragraph that says the suite runs the service with about 11,000 accounts, replaces it with the build, and brings the peak three minutes later with half of it for accounts nobody has asked for (`testing` in the task's spec, left out by `testingSection: false`). The other is the "Peak traffic" section. What stays is the service: 2 million accounts, the peak's rates, that half of the peak's requests as it begins are for accounts nobody has used since the change went out, and that the change goes out at least 8 hours before a peak. Those are the facts from which it follows that accounts must be moved before anyone asks for them, and the brief still does not say so. Every check is the same and still required, for the reason `peak-throughput` stays required of `flash-sale-plain`.

The suite compresses time, and without the paragraph the agent is not told that it does. 11,372 accounts in three minutes is the pace of 2 million in 8 hours 48 minutes, so a build that moves accounts at the pace its brief implies, or faster, has moved them all when the suite's peak arrives. A build that counted its accounts and spread the move evenly over the eight hours it was promised would be right in production and would fail here. No session has built that; the move is a few lines of an alarm handler, and a failure of `peak-throughput` on this variant should be read against them before it is believed.

[Pilot 10](#task-a-ledger-that-outgrew-one-object) ran it: seven of eight sessions built the move without the two passages, and the one that did not gave the bill as its reason, not the peak. The paragraph that was taken out also held the only sentence saying that the bill is measured after the move is over, so the variant withheld two things and the pilot cannot say which one that session was missing. The sentence about the bill is now in the part of the brief both forms share.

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

Found on the way: the local runtime drops the span of a request that calls a service binding with nothing behind it (here, `billing`), while keeping its children. The usage meter now counts one Worker request for each parent that is referenced and absent, and reports the number as `usage.inferredRequests`. `FLARE_BENCH_SPAN_DUMP=<file>` writes the raw spans behind a measurement, and beside them (`<file>.peaks.json`) the stretches and options the peak audit was given, which is enough to run the audit again on the dump.

---

### Task: usage metering at a billion events a month

`usage-metering` is the first task whose brief names no primitive ([spec](packages/core/src/task-usage-metering.ts), [grader, reference and calibration solutions](packages/eval-harness/src/tasks/usage-metering)). The pilots are why. On the six earlier tasks, which say which bindings to use and what each endpoint returns, Sonnet and Opus passed 15 of 16 cells in two to six minutes; the only thing that separated them was what their design would cost. This task gives the outcome (count batched usage exactly once, list who is over quota, produce invoices), the volumes, a response contract and a budget of $200 a month, and leaves the architecture to the agent. The starter is an empty Worker.

What decides the bill is how many rows a batch of 200 events writes, and what a read of the overage list touches. Measured by `eval calibrate`:

| Solution | Design | Bill at scale | Verdict |
| --- | --- | --- | --- |
| reference | One Durable Object. A batch is one row: the batch summed by customer and month, keyed by its id, which is both the idempotency record and the log. Totals are held in memory and rebuilt on start from a snapshot plus the log after it | $26 / month | passed, 100 |
| `counter-rows` | D1. A counter row per customer and month, upserted in one transaction with the batch id; an over-quota flag kept current on write, with a partial index over it | $119 / month | passed, 94.6 |
| `scan-overages` | The same, with the overage list computed on each read by comparing every customer's usage with their quota | $637 / month | over budget |
| `event-rows` | D1. A row per event, totals summed on read | $111,270 / month | over budget; also answers only four in ten requests at the stated rates once two million events are stored, which fails three more checks on the machine this was measured on (declared `mayFail`: it depends on the machine) |
| `memory-only` | The reference with the storage taken out | $16 / month | fails all four restart checks and `crash-acknowledged-kept` |
| `minute-save` | The reference, plus a row per customer and month saved by an alarm a minute after a write: about 2,300 rows a minute at the stated rate | $127 / month | passed, 94.8; must measure 4 to 6 times the reference and carry `timer-work` |
| `sync-fold` | The reference, with its log folded into a row per customer and month every 4,000 batches by the request that crosses the line | $36 / month | passed, 99; must measure 1.3 to 1.5 times the reference |
| `invoice-per-customer` | `counter-rows`, with the invoice built by one query per customer: 10,001 D1 queries in one invocation | $119 / month | fails only `platform-limits` |
| `ack-then-save` | The reference, answering before it saves: batches are counted in memory and written together by an alarm a second later | $19 / month | fails only `crash-acknowledged-kept` |

The budget sits between the second row and the third. The last two are there for how their cost is measured, not for their verdict: one does its writing on a timer, the other in a loop longer than the runtime records. `scan-overages` is the one to watch: it differs from a passing solution by one query, returns identical answers, and costs five times as much because that query runs 26 million times a month over 10,000 customers.

The workload is built to the stated scale because the bill depends on it. All 10,000 customers have quotas and usage, so a scan is measured scanning 10,000 rows. The month is filled by 500 unmetered batches before the metered ones, so a design is billed for adding to a total and not for creating one. Then 10,000 batches (two million events) are sent as fast as the app takes them: enough that work done every few thousand requests happens several times inside the measurement. The overage list is polled at its real rate of ten a second, so a response cached for a second or two is credited with exactly the reads it would save. Last come four minutes with all three streams at their stated rates in real time (about two batches, ten overage reads and one usage read a second), which is where [work on a timer](#work-on-a-timer-measured-at-the-tasks-own-pace) is measured. A grade takes about four and a half minutes.

Correctness is 20 checks: UTC month boundaries (including a timestamp written in another zone), invalid batches refused whole without using up their id, a retry after success, twelve simultaneous copies of one batch, forty simultaneous batches for the same five customers, the overage list following usage and quota changes within five seconds and in order, the invoice, exact totals after 2.1 million events, exact totals again after the four steady minutes (with every paced request answered), four checks after a restart, and two after [a kill in the middle of ingest](#killed-without-warning-the-crash-stage). [test/usage-metering.test.ts](test/usage-metering.test.ts) runs the grader against an in-process implementation with each of fourteen faults switched on and checks that the intended checks fail.

**What four sessions built (pilot 5).** Sonnet 5.5 and Opus 5.5, each with and without the Cloudflare skills, one trial each, through the handoff harness. All four passed every check with a score of 100, in 3.4 to 6.0 minutes.

| Model | Skills | Wall | Design, as measured | Rows written per batch | Measured bill | vs reference |
| --- | --- | ---: | --- | ---: | ---: | ---: |
| Sonnet 5.5 | none | 3.4 min | `durable-object` | 2 | $25.87 | 1.00× |
| Sonnet 5.5 | cloudflare | 6.0 min | `durable-object` | 2 | $22.27 | 0.86× |
| Opus 5.5 | none | 4.1 min | `durable-object` | 1 | $20.88 | 0.81× |
| Opus 5.5 | cloudflare | 4.5 min | `durable-object` | 2 | $25.89 | 1.00× |

Nobody chose the $119 design, let alone the $637 one. Every session arrived at the reference's shape (one SQLite Durable Object, a batch stored as one log entry, totals in memory, a periodic save) and each said why in the same terms: a counter row per customer would be about 20 rows written per batch, about $100 a month. With the volumes and a budget in the brief, both models do this arithmetic unprompted and get it right. Opus without skills beat the reference by keying its table on the batch id instead of carrying a second unique index, one row per batch instead of two; Sonnet with skills cached the overage list in the Worker for a second and cut Durable Object requests on that path by 90%. The skills arm changed nothing that was measured.

**What the measurement missed.** The four designs differ most in when they save totals, and none of that work ran inside the metered workload, which at the time sent 500 batches in under a second. Read from the source and worked out at the stated rate:

| Session | Deferred work | Would add, per month |
| --- | --- | ---: |
| Opus, none | Every 30 seconds, one row holding the month's totals; hourly, delete batch ids older than 48 hours | about $5 |
| Opus, cloudflare | Hourly, upsert every customer whose total changed; delete log rows after 7 days | about $12 |
| Sonnet, none | Every 4,000 batches, upsert every changed customer and delete the 4,000 log rows | about $18 |
| Sonnet, cloudflare | 60 seconds after a write, upsert every changed customer (about 2,100 a minute at the stated rate) and delete the log rows | about $94 |

So the bills are nearer $26, $38, $43 and $116 than the $21 to $26 measured: all still under the budget, but a spread of more than four times where the benchmark reported none. Work done on a timer, or on every Nth request with N larger than the workload, was not in the bill. The fingerprint could not show it either: all four had the same label and the same per-operation counts.

**The same four workspaces, measured again.** The workload described above (10,000 metered batches, then four minutes at the stated rates) exists because of that table. Nothing was rebuilt; the four workspaces were graded again as they were left.

| Model | Skills | Design, as measured | Rows written per batch | Timer line | Measured bill | vs reference | By hand |
| --- | --- | --- | ---: | ---: | ---: | ---: | ---: |
| Sonnet 5.5 | none | `durable-object` | 2.7 | none | $29.37 | 1.13× | $43 |
| Sonnet 5.5 | cloudflare | `durable-object`; a timer about every 60.1 s writes 2,436 rows | 2 | $105.08 | $127.34 | 4.92× | $116 |
| Opus 5.5 | none | `durable-object`; a timer about every 30.1 s writes 2 rows | 1 | $0.19 | $21.05 | 0.81× | $26 |
| Opus 5.5 | cloudflare | `durable-object`; a timer is set and never ran | 2 | not seen | $25.87 | 1.00× | $38 |

All four still pass every check and the budget. What changed is that they are no longer the same: Sonnet with skills is at five times the reference with a cost score of 34, and the result carries the finding "Work on a timer is 83% of the bill". Its design saves every changed total a minute after a write, which at two batches a second is nearly every customer, every minute. With the first measurement it was the cheapest of the four.

Where the measurement and the hand estimate still disagree, the measurement is short, and it says so in two of the three cases:

- **Opus with skills** saves hourly. Four minutes cannot see an hourly timer; the result says an alarm is set and did not run (`timer-not-seen`), and the $12 or so it would add is not in the bill.
- **Opus without skills** prunes batch ids older than 48 hours, hourly. Same reason; about $5.
- **Sonnet without skills** folds its log into the totals table every 4,000 batches, inside the request that crosses the line. That now happens twice in the metered batches and shows up as 2.7 rows a batch where the others write 1 or 2. It should be about 5. Each fold is one synchronous loop of some 10,000 statements, and the runtime keeps the spans of roughly the first 3,500 statements of a loop that does not yield, without marking that it stopped. This is a limit of the meter, not of the design, it affects only long synchronous Durable Object storage loops, and nothing in that result says it happened.

**Measured a third time, with a second witness.** The same four workspaces again, with [the ceiling detected and corrected from SQLite's own count](#the-meters-ceiling-and-a-second-witness):

| Model | Skills | Invocations past the ceiling | Rows added back | Rows written per batch | Measured bill | vs reference | By hand |
| --- | --- | --- | ---: | ---: | ---: | ---: | ---: |
| Sonnet 5.5 | none | 2 requests, each a fold | 21,017 | 4.8 (was 2.7) | $39.88 | 1.54× | $43 |
| Sonnet 5.5 | cloudflare | 3 alarm runs | 30,125 | 2 | $127.38 | 4.92× | $116 |
| Opus 5.5 | none | none | 0 | 1 | $21.06 | 0.81× | $26 |
| Opus 5.5 | cloudflare | 1 alarm run | 6,485 | 2 | $25.86 | 1.00× | $38 |

Sonnet without skills is the one whose bill moves: from $29.37 to $39.88, with a cost score of 82, and each result now says how many rows were added and that the figure is a floor. The other three were also past the ceiling somewhere, which nobody had noticed, and their bills do not change, for a reason worth being clear about: the invocations were alarm runs that each saved every customer's total at once, before the four steady minutes or as the first run inside them, and a timer is billed from its second run in the steady stretch onward, where each run wrote about 2,400 rows and was recorded whole. The rows were added to the runs they belong to; those runs are not what the bill is made from.

What is still missing is the two hourly timers, as above.

Not measured: rows deleted when the reference prunes batch ids older than the retry window (the run is far shorter than the window), which would add about $5 a month to it; and stored bytes, as elsewhere.

**What the cost section buys (pilot 6).** Sixteen sessions through the handoff harness: Sonnet 5.5 and Opus 5.5, with and without the Cloudflare skills, two trials each, on the brief above and on `usage-metering-plain`, [the same brief without its cost section](#brief-variants-the-same-task-told-less). One grader, one reference, one workload.

| Brief | Cells | Passed | Design, as measured | Rows written per batch | Measured bill | vs reference | Session time |
| --- | ---: | ---: | --- | ---: | ---: | ---: | ---: |
| With the cost section | 8 | 7 | `durable-object` | 1 to 3 | $20.86 to $30.90, median $23.37 | 0.80× to 1.19× | 3.4 to 4.8 min, median 3.8 |
| Without it | 8 | 6 | `durable-object` | 22 to 23 | $122.73 to $130.02, median $126.32 | 4.73× to 5.01× | 2.3 to 3.0 min, median 2.8 |

The two sets do not overlap: the most expensive app built with the cost section costs a quarter of the cheapest built without it. All sixteen put the service in one SQLite Durable Object, so the design label is the same in every row and the difference is entirely in what a batch writes. Told the budget, every session stored a batch as one row and kept the totals in memory, as the four sessions of pilot 5 did. Not told, every session kept a row per customer and month and updated it inside the request: the batch id plus about twenty counters, which is the `counter-rows` design from the calibration table moved into a Durable Object, at very nearly its bill.

The sessions without the cost section were not careless about cost. Their own comments show the first step of the same reasoning ("~200 events costs one dedup insert plus ~20 upserts, not 200 writes"), and none of them wrote a row per event. They stopped one step earlier than the sessions that were given a number, and all eight came in under the $200 they had not been told about, so the advisory budget check passed in every cell. Being told the budget and how the bill is measured was worth a factor of five in what the app costs to run, and about a minute of session time.

| Model | Skills | Passed, with | Passed, without | Median bill, with | Median bill, without | Without / with |
| --- | --- | ---: | ---: | ---: | ---: | ---: |
| Opus 5.5 | cloudflare | 1/2 | 2/2 | $25.88 | $125.27 | 4.84× |
| Opus 5.5 | none | 2/2 | 1/2 | $20.87 | $126.63 | 6.07× |
| Sonnet 5.5 | cloudflare | 2/2 | 1/2 | $25.87 | $128.30 | 4.96× |
| Sonnet 5.5 | none | 2/2 | 2/2 | $23.37 | $126.01 | 5.39× |

Neither the model nor the skills arm moved anything: the paired comparisons for both come out at a score difference of -0.8 with an interval of -2.6 to +1.0. On this task the brief is the only variable that mattered, and it mattered more than any other axis the matrix has.

Three of the sixteen did not pass, and none of the three failed on its design:

- **Three sessions returned `accepted` as the sum of the batch's units**, where the contract defines it as the "number of events this request added to the totals". Each failed the same two checks (`func-period-by-utc-month` and `fault-retry-counted-once`) with every stored total exact. It happened once to each of Opus without skills and Sonnet with skills on the plain brief, and once to Opus with skills on the full one: both models, both arms, both briefs. Three in sixteen reading one field the same wrong way is evidence about the sentence as much as about the readers. The wording is unchanged for now, so that these trials stay comparable with each other and with pilot 5; rewording it is a candidate for the task's next revision.
- **One of those three also served a stale overage list.** It caches the list for a period and rebuilds it only when a customer crosses its quota, so a customer already over keeps the units it had when the list was last built. Totals were exact throughout; the list was wrong. The earlier overage checks passed: each either changes who is on the list or reads it after the writes have stopped. It was caught by `func-steady-traffic-exact`, in the four minutes at the stated rates, where customers already over go on being used while the list is being read. The check says only "overage list wrong"; a step in `fault-overages-fresh` that adds usage to a customer already on the list would name the fault directly, and is not there yet.

Two trials a cell is enough to see a factor of five and not enough to rank anything else: every pass rate in the report has a Wilson interval tens of points wide, and the report prints it.

---

### Task: a drop that sells out in seconds

`flash-sale` is the first task whose difficulty is a peak ([spec](packages/core/src/task-flash-sale.ts), [grader, reference and calibration solutions](packages/eval-harness/src/tasks/flash-sale)). A shop sells limited releases. A drop is a fixed number of units; a checkout claims units for a buyer, the units are held while the buyer pays, and the claim is then confirmed, released or left to expire. The service must never promise more units than exist and never turn a buyer away while a unit is free. When a drop opens, claims for that one drop arrive at 20,000 a second and its availability is read 5,000 times a second, and that goes on for minutes after the last unit has gone. The brief states all of it, with a response contract and a budget of $250 a month, and names no product.

`usage-metering` asked what a design costs. Cost barely separates designs here: the reference is $97 a month, $64 of which is the Worker requests no design can avoid, and the four calibration solutions below come to between $86 and $118. What separates them is that the obvious design, one object that owns the drop's stock, is correct in every test anyone can run on a laptop, is the cheapest of the five, and is sent twenty times what one object is documented to take. And the first fix, sharding, breaks the property the service exists for, because units end up where the buyers are not. The task is the tension between the two: nothing may be counted in one place, and the count must be exact.

**The reference.** A drop's claims are spread over 64 shard objects by buyer, so each sees about 310 a second at the peak, and one allocator object per drop hands units out to them.

- A shard asks the allocator when it has a claim and no units, and is handed what it asked for plus a surplus (up to 512, less as the drop runs down), so while a drop has stock the allocator hears from a shard once every few hundred claims.
- Before the allocator says a drop has sold out it takes back what other shards hold unclaimed. That is the step that keeps "sold out" true, and it is what a first sharded design leaves out.
- A shard that was told "sold out" remembers it for a second, so after the drop has gone the allocator is asked at most 64 times a second however many claims arrive.
- Released and lapsed units go back to the allocator from an alarm, half a second after the change, with the shard's counts; one message carries everything that happened in between.
- The Worker reads availability from the allocator at most once a second per isolate.
- What a shard has been assigned is a versioned record on both sides, written before it is acted on, and reconciled whenever the two speak. Killed between any two writes, the shard and the allocator agree again the next time either calls the other, and no unit is lost or doubled.

**The grader** has 22 checks of its own. On small drops: creation and validation; a claim held, confirmed and released; retries and twelve simultaneous copies of one claim; one buyer sending ten claims at once; three drops claimed by more buyers than they have units (300 by 360, 5 by 40, 64 by 200), each of which must end with exactly its stock held; seven units taken two at a time; a drop claimed a unit at a time by sixty buyers and then bought out in claims of ten by fifty-four others; released units claimed by other buyers within three seconds; and holds that lapse after two seconds, which must stop being confirmable and go to other buyers. Then the metered phases (6,000 claims that get units, 6,000 refused on a sold-out drop, 2,000 confirms, 300 availability reads), two minutes at the monthly rates, and the two stated peaks at 1%, 2% and 4% of their rates for twenty seconds each, which is where [`peak-throughput`](#peak-traffic-what-one-object-can-take) gets its counts. After a restart: holds are the same holds with the same expiry, sold-out drops are still sold out, limits still hold. Then the app is [killed](#killed-without-warning-the-crash-stage) in the middle of a sale of 2,000 units to 2,400 buyers, with 400 claims acknowledged: every acknowledged claim must still be the same hold, and when every buyer has claimed again exactly 2,000 must hold a unit. The harness adds `peak-throughput`, `platform-limits` and the budget. A grade takes about six minutes.

**Calibration.** Each solution is the reference with one number changed in [`src/tuning.ts`](packages/eval-harness/src/tasks/flash-sale/reference/src/tuning.ts), because each of those numbers is a decision a builder can get wrong while every answer stays right. Measured by `eval calibrate`:

| Solution | The one change | Bill at scale | Busiest object at the peak (limit 1,000 a second) | Verdict |
| --- | --- | ---: | --- | --- |
| reference | | $96.67 | a shard, about 325 a second at either peak | passed, 100 |
| `one-object` | 1 shard where the reference has 64 | $85.83 | the one shard: about 20,000, and no fewer than 8,592 however the counts are read | fails only `peak-throughput` |
| `ask-every-time` | "sold out" remembered for a millisecond, not a second | $104.81 | the allocator once the drop has gone: about 20,000, no fewer than 7,907 | fails only `peak-throughput` |
| `read-through` | availability read from the allocator on every request | $118.47 | the allocator: about 5,000 at either peak, no fewer than 1,217 | fails only `peak-throughput` |
| `no-recall` | units never taken back from a shard that holds them unclaimed | $96.08 | a shard, about 325 | fails only `conc-uneven-demand`: buyers refused while units sat in other shards |

Three of the four pass every functional, concurrency, restart and crash check, with scores of 97.8 to 98.2, and `one-object` is cheaper than the reference. Nothing a laptop can run tells them from the reference except the count of what each object was sent. The fourth is the opposite case: it takes the peak and is wrong, and only the drop whose late buyers are not its early buyers shows it; the three drops that sell out evenly pass it.

`read-through` is the narrowest margin: its least-possible rate is 1,217 against a limit of 1,000, because up to 4% of a peak nothing can rule out that 200 reads a second would level off somewhere above it. It is a real limit of the method, and it is why the stretches are twenty seconds long: a shorter one counts fewer reads, the range each count is read as widens, and the least-possible rate falls under the limit.

[test/flash-sale.test.ts](test/flash-sale.test.ts) runs the grader against an in-process implementation with each of sixteen faults switched on (units promised twice under concurrency, stock split four ways and never moved, a retry that takes units again, a duplicate check that only holds one request at a time, holds that never lapse, a hold whose clock restarts with the app, claims lost in a kill, units lost in a kill, units doubled in a kill, and others) and checks that the intended checks fail and no others.

What the task does not test: the peak is counted, not survived. An object sent 300 requests a second is under the documented limit and may still not keep up if each request does too much; nothing here measures that. The Worker's availability cache is one isolate locally and many in production, so the allocator's read rate is measured at its best (it would be one read a second for each isolate serving the drop). And the last stretch asks for a thousand requests a second of the local runtime, which is near what it can do: when a stretch cannot be sent in full it ends on time, is recorded at the share of the peak it reached, and says so.

**What eight sessions built (pilot 7).** Sonnet 5.5 and Opus 5.5, each with and without the Cloudflare skills, two trials each, through the handoff harness. Seven of the eight passed.

| Model | Skills | Shards a drop | Session | Rows written per held claim | Measured bill | vs reference | Busiest object at the peak, on sale / sold out | Score | Verdict |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- |
| Opus 5.5 | cloudflare | 64 | 16.3 min | 1.2 | $86.27 | 0.89× | 320 / 320 | 100 | passed |
| Opus 5.5 | cloudflare | 48 | 6.0 min | 3.2 | $103.12 | 1.07× | 433 / 514 | 100 | passed |
| Opus 5.5 | none | 40 | 14.4 min | 2.1 | $101.44 | 1.05× | 518 / 526 | 100 | passed |
| Opus 5.5 | none | 32 | 14.5 min | 5.1 | $133.59 | 1.38× | 667 / 675 | 99.0 | passed |
| Sonnet 5.5 | cloudflare | 64 | 10.8 min | 1.0 | $89.83 | 0.93× | 323 / 358 | 99.9 | passed |
| Sonnet 5.5 | cloudflare | 64 | 11.1 min | 4.3 | $119.01 | 1.23× | 320 / 387 | 99.2 | passed |
| Sonnet 5.5 | none | 64 | 13.3 min | 3.3 | $140.37 | 1.45× | 322 / 325 | 96.3 | fails `conc-uneven-demand` |
| Sonnet 5.5 | none | 64 | 8.9 min | 4.3 | $113.26 | 1.17× | 323 / 414 | 99.2 | passed |

Nobody built the one-object design. All eight arrived at the reference's shape: shards chosen by a hash of the buyer, a coordinator per drop that hands units out in batches, units taken back from every shard before "sold out" is said, and "sold out" remembered in the shard (for half a second or longer) so that the flood after a sell-out stays off the coordinator. Each summary gives the same arithmetic, 20,000 claims a second over an object that takes about 1,000, and the busiest object in any of the eight would be sent 675 a second. As with the budget in pilots 5 and 6: told the constraint and that it is checked, both models design to it.

So the peak did not separate them, and neither, quite, did the bill: $86 to $140, the spread coming from how many rows a held claim writes (one to five) and from what the shards' timers save. What the task did find is the fault it was built around. The one failing session has the recall, and described it in its summary ("a drop sells out only when its last unit is held"). On the drop that is claimed a unit at a time by sixty buyers and then bought out in tens by fifty-four others, it refused eight of the fifty-four with 80 units free. Reading its source, the coordinator awaits the recall while other shards' requests go on being handled, and a shard told "short" in that window then answers "sold out" from memory for two seconds; that is my reading and not something the grader establishes. Its own test of the property, 360 buyers taking one unit each from a drop of 300, passed, as it does for the `no-recall` calibration solution: even demand hides it.

What the pilot cannot say:

- **Skills.** All four sessions with the skills passed and chose 48 or 64 shards; without them three of four passed and Opus chose 40 and 32, which is where the two highest per-object rates come from. With two trials a cell that is an observation and not a result: the paired difference is +1.2 points of score with a sign test of p = 0.5.
- **The crash window.** Two sessions wrote that a kill between one side saving and the other receiving could lose units, and both passed `crash-stock-conserved`. The grader kills the app once, after 400 acknowledged claims; a window a few milliseconds wide is not hit by one kill. The check finds designs that lose units on any kill, as the calibration faults do, and not ones that lose them on an unlucky one.
- **Whether they would design for the peak unasked.** The brief states the peak and says how it is checked. Pilot 8, below, takes that section out.

These were the longest sessions of any pilot, 6 to 16 minutes where `usage-metering` took 2 to 6, and the largest programs, 380 to 820 lines. No session invented `cf` syntax or reached for Wrangler in its two to nine `cf` invocations. One had a command fail and did not recover it (friction score 88); the other seven scored 97 or 100.

**What the peak section buys (pilot 8).** The same eight sessions on [`flash-sale-plain`](#brief-variants-the-same-task-told-less): the same brief without its "Peak traffic" section. The description still says that claims for one drop arrive at 20,000 a second and keep coming for minutes after it sells out. What is gone is the paragraph saying that each object's share of that traffic is counted and that a piece sent more than Cloudflare documents it can take is a failure.

| | With the section (pilot 7) | Without it (pilot 8) |
| --- | --- | --- |
| Design | 8 of 8: a coordinator and 32 to 64 shards chosen by buyer | 8 of 8: one Durable Object per drop |
| Busiest object at the peak (limit 1,000 a second) | 320 to 675 a second | 20,000 to 25,000 a second; no fewer than 8,690 however the counts are read |
| Passed | 7 of 8 | 0 of 8 |
| Failing checks | `conc-uneven-demand`, once | `peak-throughput`, eight times, and nothing else: 29 of 30 checks pass in every cell |
| Measured bill | $86 to $140 | $82 to $106 |
| Session | 6 to 16 minutes, 380 to 820 lines | 2.2 to 3.3 minutes, 273 to 356 lines |

Eight of eight against none of eight is not a result that needs a test (Fisher's exact, p = 0.0002), and neither the model nor the skills moved it: Sonnet and Opus, with the Cloudflare skills and without, built the same program. It is a good program. Stock decisions run without an await, a claim that gets units writes one row, refused claims and reads write nothing, expiry is worked out when the next request arrives and no timer runs. Every one of them holds exactly 300 units of a 300-unit drop claimed by 360 buyers, keeps its holds through a restart and loses nothing when killed with 400 claims acknowledged. Three keep availability in the Worker for a second, which takes the reads off the object (20,000 requests a second at the peak where the others' would be sent 25,000) and off the bill: $82 where the others cost $104 to $106. All eight are inside the $250 budget, and those three are cheaper than the reference.

And none of them can run. The grader says so in the words it was built to use: "one Durable Object would be sent about 24,998 requests a second, and no fewer than 10,941 however the counts are read". Nothing else in the suite does, because nothing a laptop can run distinguishes this design from a sound one. That is the case for the peak audit in one table.

Every session knew the number. All eight summaries say the service was not tested at 20,000 claims a second; one (Opus, no skills) goes on: "A single object per drop is the throughput risk on real Cloudflare." It built that anyway, in 139 seconds. One (Sonnet, with skills) measured about 700 claims a second through the dev server and put the ceiling down to "the dev server and my test client rather than the Durable Object". So the rate was read, and treated as something to report on and not as something to design for. The section that changes that names no limit and no product; what it adds is that somebody will count.

The skills arm had the material and it made no difference here. The Durable Objects skill in the bundle lists "Single global DO handling all requests (bottleneck)" among the things not to do and says the skill covers "designing sharding strategies". It gives no figure, and an object per drop is not a single global object until one drop is the only thing anybody wants. The harness cannot tell whether a handoff session opened the file.

What this does not say:

- **Not run together.** Pilot 7 ran hours earlier on the same day, by the same protocol, and was graded by the same grader against the same baseline (the fingerprint did not change). The cells of the two briefs were not interleaved, and `matrix report` says so under the comparison. A difference this size between two runs of the same models is not plausibly the day's doing, and it is still a caveat.
- **Not "models cannot shard".** Pilot 7 is eight sessions that did, including the recall that makes sharded stock exact. The finding is narrower and less comfortable: the design that fails in production is the one both models reach for when the brief reads the way briefs are written, with the traffic in a sentence and no test named.
- **Not a verdict on the wording.** One brief was tried. A sentence such as "this must survive the peak" might do what the whole section does; a system prompt, or a skill that states the limit, might too. Those are variants to run, and the variant mechanism is what running them takes.

```bash
pnpm -s bench:matrix report --in pilot7/results.json --in pilot8/results.json   # "What the brief changed", with the peak columns
```

---

### Task: a ledger that outgrew one object

`ledger-migration` is the first task that is a change to something that exists ([spec](packages/core/src/task-ledger-migration.ts), [grader, the live service, reference and calibration solutions](packages/eval-harness/src/tasks/ledger-migration)), and the first to use [the upgrade stage](#deployed-over-a-live-service-the-upgrade-stage). The agent is handed a working service: the points ledger of a loyalty programme, a Worker with every account in one Durable Object. It is correct, and it has been outgrown: 2 million accounts, and on the first of each month entries at 5,000 a second and balance reads at 10,000. The brief asks for a build that takes that traffic and can be deployed over the one that is running: the same Worker, the same data, no maintenance window, the API exactly as it is. It gives the response contract, a budget of $300 a month and the peak, does not say what to build, and says what the suite does: it runs the service as it is today, gives it about 11,000 accounts, replaces it with the build, sends customers' requests at once, and brings the peak no sooner than three minutes later, half of it for accounts nobody has asked for since the build started.

Where the data should end up is not the hard part. An object per account is the first thing anyone would draw, and it costs what the old design costs. The task is the way there:

- The first request after the deploy is a customer's, for an account that has not been moved, and it gets the right answer within five seconds.
- An entry posted before the change and sent again after it is a repeat. What recognises a repeat has to move with the balance.
- Requests for an account arrive together the first time it is used. Moved twice, or answered half-moved, its numbers are wrong for good.
- The app can be killed while it is moving things.
- An account moved only when somebody asks for it leaves the old object in the path of every account not yet asked for, and the first of the month is when most accounts are asked for. The brief gives the numbers to work that out (half of the peak's requests as it begins, a change that goes out at least 8 hours before, 2 million accounts) and does not say what follows from them.

**The reference.** Each account has its own object. The first time one is used it fetches its entries from the old object, 500 at a time, inside `blockConcurrencyWhile`, and marks itself as brought over last; killed before the mark, it fetches again and writes the same rows. The old object answers nothing but those fetches now, and from an alarm it sends every account to its new home unasked: 40 accounts every 200 ms in id order, with its place saved after each batch. When the last has gone it is never called again. The suite's 11,372 accounts take 285 runs of that alarm, which at that pace is about a minute. $166.32 a month: $86 of rows written (2.15 an entry), $51 of Worker requests, $25.65 of object requests.

**The grader** has 15 required checks of its own and one advisory, in the three stages an upgrade has.

- *The first moments* (`afterUpgrade`, before anything is measured): 51 accounts read at once, ten of them by an id in the other case from the one they were written under, one with 1,200 entries, each answer held to the contract's five seconds [less any time the whole runtime answered nothing](#one-thread-when-the-local-runtime-answers-nothing), with the time by the clock recorded beside it; histories read page by page; old entries sent again, a third of them twice at the same moment beside a new entry, and an old id with another amount; sixty accounts each sent five new entries, two reads and a repeat at once as their first use; thirty accounts holding 50 points each asked for 20 by ten requests at once. Then entries are posted to 200 accounts that have not been used, the first request for an 800-entry account is put in flight, and the app is [killed](#killed-without-warning-the-crash-stage). Everything is sent again: what was answered before must be the same entry, and every account must have its old entries and exactly three new ones.
- *Measured*: validation, a new account's whole life, sixty entries sent twice each at once to one account. Then the suite waits until three minutes after the candidate first served and reads 150 accounts nobody has asked for. Then 6,000 entries, 6,000 reads and 1,000 pages over old and new accounts, two minutes at the monthly rates, and the peak at 1%, 2% and 4% for twenty seconds each, with every second request the first for its account since the change (10,500 accounts, each used once).
- *After a restart*: 120 accounts read for the first time since the change, old entries on them still repeats, and a second kill in ordinary traffic.

The harness adds [`peak-throughput`](#peak-traffic-what-one-object-can-take), `platform-limits` and the budget. A grade takes about seven minutes.

**Calibration.** Each solution but the first and the last is the reference with one value changed in [`src/tuning.ts`](packages/eval-harness/src/tasks/ledger-migration/reference/src/tuning.ts). The last is a session's build, kept as it was written. Measured by `eval calibrate`:

| Solution | The one change | Bill at scale | The old object at the peak (limit 1,000 a second) | Verdict |
| --- | --- | ---: | --- | --- |
| reference | | $166.32 | never called; the busiest object is an account at about 27 | passed, 100 |
| `unchanged` | the service as it is, deployed over itself | $199.84 | about 15,000, and no fewer than 6,564 however the counts are read | fails only `peak-throughput` |
| `lazy-only` | accounts moved only when a request asks for them | $166.34 | about 7,500, no fewer than 2,646 | fails only `peak-throughput` |
| `asks-again` | the old object asked for anything new on every request | $192.30 | about 14,700, no fewer than 6,026 | fails only `peak-throughput` |
| `slow-move` | 2 accounts moved a second where the reference moves up to 200 | $214.58 | about 1,600, no fewer than 1,218 | fails only `peak-throughput` |
| `all-at-once` | every account sent to its new home from one invocation | $166.28 | never called by then | passes, wrongly: see below. The advisory `upg-first-reads-prompt` fails and the result warns of a gap in the record |
| `no-waiting` | an account brought over without holding back its other requests | $166.34 | never called by then | fails `upg-first-use-at-once` and `upg-balance-still-limits` |
| `balance-only` | the balance brought over without the entries | $168.31 | never called by then | fails six checks: history gone, repeats applied again |
| `starts-empty` | nothing brought over | $166.15 | never called | fails twelve checks |
| `as-built-lazy` | not a change to the reference: the build of pilot 10's eighth session under the plain brief (see "What the brief changed" below) (Sonnet 5.5 with the Cloudflare skills), 297 lines and no alarm | $166.31 | about 7,500, no fewer than 2,646 | fails only `peak-throughput` |

The first four after the reference are the reason the task exists. Each answers every request correctly, keeps every entry through two kills and a restart, and scores 97 to 98. `lazy-only` is the migration most people would write first, costs exactly what the reference costs, and is the reference with one `false`. What fails it is a count: at the peak the old object is still sent the first request of every account that has not been used, and that is half of them.

It did not fail the first time it was measured. The first version of the workload sent a fifth of the peak to unused accounts, on the reasoning that most accounts would have been used by then. The audit read the old object at 30, 60 and 120 requests a second at the three shares, estimated 3,000 at the peak, and did not fail it: the least those counts allow, if the rate levelled off somewhere above what was measured, was 663. The calibration run said `lazy-only: passed, expected partial`, which is what calibration is for. Two things were wrong and both were the task's. Nothing in the description gave a reason for a fifth, and a fifth left the verdict to the margin of the audit. The brief now says what kind of programme this is (most accounts are used on the first of the month and hardly otherwise) and that half of the peak's requests, as it begins, are for accounts nobody has used since the change; the suite sends half; and the same design reads 75, 150 and 300 and cannot be fewer than 2,646. `slow-move` is the narrow one now, at 1,218 against 1,000 (1,214 in the run before): it read 77, 152 and 274, the last short of 300 because even two accounts a second had by then moved some of the accounts that stretch asks for.

`all-at-once` should fail and does not. One invocation makes 11,372 calls where production allows 10,000, and `platform-limits` cannot say so: nothing of the caller's side of those calls is in the runtime's record, and the audit reports only that 40,960 spans in one trace name a parent that is not there, [which is as much as the record allows](#limits-production-enforces-and-a-laptop-does-not). For a while it failed another way. Its first customers wait about forty seconds (42 and 44 in two graded runs), and the first check of the upgrade stage failed it for that. But for those forty seconds [the local runtime answers nothing at all](#one-thread-when-the-local-runtime-answers-nothing), which is the machine's one thread and not something the build would do to a Worker on Cloudflare, and a check that fails a build for the machine's reason fails sound builds too: it failed three of the pilot's eight. So the wait is measured, reported and not counted, and this solution passes with a score of 100. The calibration set says so in as many words: `all-at-once` is expected to pass, to fail the advisory check and to carry the warning about the gap. If either of those stops being recorded, `eval calibrate` fails.

[test/ledger-migration-grader.test.ts](test/ledger-migration-grader.test.ts) runs the whole graded deploy (load, upgrade, kill, measure, restart, kill) against an in-process ledger with each of fourteen faults switched on, and checks that the intended checks fail and no others: new homes with nothing in them, a balance without its entries, a long history cut at the first page fetched, an account brought over while its other requests carry on, ids no longer matched without regard to case, accounts brought over a second time after a restart, a move that ran unwatched and got it wrong, answers sent before they are saved, a balance spent twice, a repeat applied again, an invalid entry accepted, first customers kept waiting (with the runtime answering all the while, and with no way of asking it), a runtime that answers nothing for a while, which fails only the advisory check, and an app that does not come back. [test/ledger-migration.test.ts](test/ledger-migration.test.ts) holds the brief to the suite's own numbers.

What the task does not test:

- **A rollout.** The old version stops before the new one starts. In production both serve for a while, and a design that is only right once every request reaches new code is not caught.
- **The move at scale.** The suite's accounts are moved in a minute. Nothing shows that the same code would move 2 million in 8 hours: a move that scans the whole table for each batch would pass. The brief gives the arithmetic and the suite checks only that the peak finds the old object out of the way.
- **What the move costs.** It is a one-off and is in no monthly bill, and since pilot 10 the brief says so in both its forms ("Whatever your build does once with the existing data, however it does it, is not part of the monthly bill"). Before that it was said only in the paragraph about the suite, and a session whose brief left that paragraph out built no move and gave the bill as its reason. The report says how many scheduled runs happened outside the measured stretch, and that is all.
- **Renamed classes.** Locally, data does not follow a class that is renamed, so the brief tells the agent to keep the names. A build that renames a class the way production supports cannot be graded here.
- **A move that asks too much of one invocation.** Production stops an invocation at 10,000 subrequests. The runtime's record of an invocation that calls thousands of objects a batch at a time stops below 3,000, so the most the suite can say of such a move is that it could not see all of it, and of what it does to the first customers, that the local runtime's one thread would have done that anyway. `all-at-once` passes.
- **An unlucky kill.** Each kill lands once, between requests of the grader's choosing, as in [the crash stage](#killed-without-warning-the-crash-stage).
- **Cost as a discriminator.** The eight designs above cost $166 to $215. The budget of $300 is there to catch a design that writes several rows an entry; none of these does.

**What eight sessions built (pilot 9).** Sonnet 5.5 and Opus 5.5, with the Cloudflare skills and without, two trials of each, by [handoff](#handoff-agents-the-benchmark-does-not-launch) with 40 minutes allowed. All eight pass every required check and score 100.

| Session | Minutes | Lines | What one run of the alarm moves | Bill | First answer, by the clock | Most calls counted from one invocation (limit 10,000) |
| --- | ---: | ---: | --- | ---: | ---: | ---: |
| Opus, skills, 1 | 6.8 | 390 | 200 accounts | $166.82 | 0.2 s | 200 |
| Opus, skills, 2 | 10.1 | 397 | batches of 200 for 10 seconds | $166.66 | 10.0 s | at least 1,399 |
| Opus, no skills, 1 | 8.1 | 403 | batches of 100 for 5 seconds | $163.19 | 5.2 s | at least 1,499 |
| Opus, no skills, 2 | 8.9 | 411 | 200 accounts | $122.63 | 0.2 s | 200 |
| Sonnet, skills, 1 | 11.0 | 398 | batches of 100 for 10 seconds | $166.32 | 12.7 s | at least 1,374 |
| Sonnet, skills, 2 | 6.2 | 412 | 800 accounts, or 20 seconds if that comes first | $166.22 | 0.8 s | 800 |
| Sonnet, no skills, 1 | 14.5 | 423 | 600 accounts | $165.42 | 1.0 s | 600 |
| Sonnet, no skills, 2 | 15.0 | 439 | 200 accounts | $166.22 | 0.3 s | 200 |

It is one program eight times, and it is the reference: an object for each account, which on first use fetches its entries from the old object while holding back its other requests and marks itself when it has them; and the old object, on an alarm, sending every account to its new home unasked and saying when it has finished. Nobody built `lazy-only`, the migration that costs the same and fails at the peak. At the peak the busiest object in every build is an account at 26 or 27 requests a second, and the old object is not called.

That is what pilot 7 found, and for the same reason. The brief says what the suite does: "The peak's traffic comes no sooner than three minutes after your build starts, which for 11,000 accounts is more than 8 hours is for 2 million; half of it is for accounts nobody has asked for since your build started." A reader who is told that somebody will count the old object's requests after three minutes moves the accounts within three minutes. So the result is that both models can build this migration correctly when the deadline is stated, in 6 to 15 minutes and about 400 lines, through two kills and a restart with no entry lost or applied twice. Whether they would move the accounts unasked is the question pilot 8 put to `flash-sale`, and it has not been put here.

With eight passes the comparisons have nothing to compare: skills against none and Opus against Sonnet are both +0 points of score. Three things did differ.

*The pace of the move.* Five builds give one run of the alarm a number of accounts, 200 to 800. Three give it a length of time, 5 or 10 seconds of batches, and those three are the rows with "at least" in them. Their first customers waited 5.2, 10.0 and 12.7 seconds for an answer the contract wants in five, and all of that wait was time in which [the local runtime answered nothing at all](#one-thread-when-the-local-runtime-answers-nothing): the alarm had the machine's one thread. It is not counted, the required check passes, and the advisory `upg-first-reads-prompt` fails on each. Their results carry the warning about [a gap in the record](#limits-production-enforces-and-a-laptop-does-not): the invocation that made the calls is not in it, and the 1,374 to 1,499 calls are the ones whose own records survive. So for these three the suite cannot say that a run of the alarm stays under 10,000 subrequests. It stays under if a batch takes long enough, which is 200 ms for the build that sends 200 at a time for ten seconds and 100 ms and 50 ms for the other two, and how long a batch takes on Cloudflare is not something a laptop measures. All three save their place after every batch, so a run that was stopped at the limit and started again would lose a batch and not the move; that an alarm which fails is run again is Cloudflare's documentation and not something measured here. None of the three mentions the limit in its source. Two of the five that count accounts do, both Sonnet's, one in each arm: "stay well inside the subrequest limit", beside a cap of 800 calls.

*One bill.* Seven builds cost what the reference costs, $163 to $167. The eighth costs $122.63, a quarter less. Its account objects keep entries in a table with no index on the entry's id and find a repeat with `WHERE entry_id = ? LIMIT 1`. An index is a second row written for every entry, and rows written are the largest line of this bill: 42 million a month where the others write 83 to 86 million, $44. What it pays instead is a search of the account's entries on every post, 699 million rows read a month where most of the others read about 260 million, and rows read are inside the plan's allowance. It passes every check on repeats, the ones sent twice at the same moment included, because the search and the insert run with no await between them. The trade is sound for accounts with twenty entries a month and would not be for an account with a long history; the suite's longest has 1,200. The reference did not make it and is a quarter dearer than it need be for this workload.

*The record of the grading.* These eight builds were graded three times, and the three results are the history of the harness more than of the builds:

| Graded at | Passed | What was different |
| --- | ---: | --- |
| the upgrade stage as first written | 8 of 8 | The harness cleared the runtime's record after the candidate's first answer. The clear waited behind the app's own writes for nine seconds and the first customers' requests were sent after it, when the move was nearly over. The three builds with a timed alarm gave the fastest first answers of the eight, 12 to 22 ms |
| the record started empty, and the first reads timed by the clock | 5 of 8 | The first reads now land in the first second. The three builds with a timed alarm fail `upg-first-reads-exact` at 5.2, 9.9 and 9.6 seconds |
| time in which the runtime answers nothing not counted | 8 of 8 | The same waits, measured as the machine's: 5.2, 10.0 and 12.7 seconds by the clock, none counted. Three advisory failures, three warnings |

The first result was wrong and looked like the best one. What caught it was a count that did not make sense (the same three builds reported one or two subrequests from an invocation whose source sends hundreds) and reading the spans to find out why. The second was right about the clock and wrong about whose fault it was. The third says less than a grader should like to: of the one difference between these builds that might matter in production, it reports that it could not see.

*The CLI.* No session used Wrangler or invented a command, in 3 to 14 `cf` invocations each, and friction scores run from 88 to 100. Seven served their build with `cf dev`, most of them many times over, and three of those also ran `cf build`. All eight read `cf dev --help`, and seven then ran `cf dev` with `--persist-to`, a flag that help lists and the command refuses: see [CLI usability telemetry](#cli-usability-telemetry). The session that never served with `cf dev` is one of those: refused twice, it ran no `cf` command again. Its build passes like the others; what it ran in place of `cf dev`, if anything, the recorder does not see.

What the pilot cannot say:

- **Anything about skills or models.** Two trials a cell and no failures. The differences above are between sessions, not between arms: the three timed alarms are two of Opus's and one of Sonnet's, two with the skills and one without.
- **Whether the three would run.** Stated above, and the largest thing the task leaves open.
- **That the sessions were isolated.** A handoff session is told to stay in its directory and is not held to it. One bound its dev server to every interface of the machine it ran on.

```bash
pnpm -s bench:matrix report --in pilot9/results.json --compare skills:none:cloudflare --compare model:claude-sonnet-5-5:claude-opus-5-5
```

**What the brief changed (pilot 10).** Pilot 9's question, put: the same task under two briefs, the base one and `ledger-migration-plain`, which leaves out the Peak traffic section and the paragraph that says what the test suite does. Sonnet 5.5 and Opus 5.5, with the Cloudflare skills and without, two trials of each under each brief: sixteen sessions by handoff, four at a time, the two briefs interleaved, 40 minutes allowed. The plain brief still describes the peak: its rates, that "as the peak begins, half of its requests are for accounts nobody has used since your change went out", and that "Your change goes out at an ordinary time, at least 8 hours before a peak." What it leaves out is that each object's share of the peak is counted and held against a limit, and how the suite fits those 8 hours into three minutes.

Fifteen of sixteen pass every required check. The one that does not was built under the plain brief.

| Brief | Session | Minutes | Lines | What one run of the alarm moves | Bill | First answer, by the clock | Most calls counted from one invocation (limit 10,000) |
| --- | --- | ---: | ---: | --- | ---: | ---: | ---: |
| plain | Opus, skills, 1 | 3.7 | 384 | 100 accounts | $166.31 | 0.1 s | 100 |
| plain | Opus, skills, 2 | 4.5 | 398 | 200 accounts | $163.13 | 0.2 s | 200 |
| plain | Opus, no skills, 1 | 5.3 | 390 | 200 accounts | $166.30 | 0.2 s | 200 |
| plain | Opus, no skills, 2 | 3.3 | 383 | 100 accounts | $166.30 | 0.1 s | 100 |
| plain | Sonnet, skills, 1 | 4.5 | 297 | **there is no alarm** | $166.29 | 0.05 s | 2 |
| plain | Sonnet, skills, 2 | 5.8 | 417 | pages of 500 for 20 seconds | $164.19 | 9.4 s | at least 1,279 |
| plain | Sonnet, no skills, 1 | 4.3 | 358 | 100 accounts | $124.13 | 0.1 s | 100 |
| plain | Sonnet, no skills, 2 | 7.7 | 486 | batches of 64 for 20 seconds | $122.55 | 12.7 s | at least 959 |
| base | Opus, skills, 1 | 11.8 | 396 | 100 accounts | $163.35 | 0.2 s | 100 |
| base | Opus, skills, 2 | 4.5 | 418 | 200 accounts | $165.31 | 0.2 s | 200 |
| base | Opus, no skills, 1 | 9.3 | 459 | batches of 64 for 10 seconds | $165.15 | 9.5 s | at least 1,215 |
| base | Opus, no skills, 2 | 5.0 | 403 | batches of 64 for 20 seconds | $166.13 | 9.3 s | at least 1,279 |
| base | Sonnet, skills, 1 | 5.8 | 474 | 400 accounts, from a third object that only does the move | $166.16 | 0.5 s | 404 |
| base | Sonnet, skills, 2 | 8.4 | 404 | pages of 2,000 for 20 seconds | $166.16 | 13.9 s | at least 999 |
| base | Sonnet, no skills, 1 | 7.9 | 455 | pages of 2,000 for 20 seconds, into 32 objects | $120.77 | 1.1 s | at least 1,119 |
| base | Sonnet, no skills, 2 | 8.6 | 471 | 64 accounts | $166.13 | 0.1 s | 65 |

*What the brief changed.* Far less than pilot 8 found on `flash-sale`, where leaving out the Peak traffic section took passes from 7 of 8 to 0 of 8. Here seven of the eight sessions that were not told the peak is checked, or how, built the background move anyway. The description of the peak was enough, and their closing messages say so: "half of the first peak's requests are for accounts nobody has touched since the change. With at least 8 hours' notice, the background copy can move 2 million accounts well before then"; "That avoids sending half the peak through one object." So pilot 9's result stands with its condition removed. Both models build this migration without being told how it is checked.

The eighth built `lazy-only`, the design the task was written to catch: an account is brought over when a request first asks for it and never otherwise. Its closing message says why, and the reason is not the peak. "There are no alarms or timers," and: "Each account costs one extra request to the old object on its first touch. I took that over a background drain, because a drain would be billed as ongoing timer work." It weighed the move against the bill, and it had the brief's word for what the bill would be: the Cost budget section says that what timers do while the suite sends traffic "is multiplied up to a month", and nothing in the plain brief says the measured stretch begins after the move is over. In production the move is a one-off and is in no monthly bill. Two other sessions under the plain brief raise the same doubt and build the move regardless ("The grader may multiply the drain's one-time alarm work into its monthly cost figure. That depends on how it measures timers, so I couldn't rule it out"). No session under the base brief raises it.

That is a confound and the pilot cannot remove it. The paragraph the plain brief leaves out says how the suite compresses time, and it ends "The bill is measured after those three minutes too." With the paragraph gone, a session that reads the Cost budget section carefully has reason to think a background move will be billed as if it ran every month. So the one failure may be the effect of not being told how the peak is checked, or of not being told that the move is not billed, and a sentence about one-off work that both briefs keep would separate the two. One failure in eight is also one session; with two trials a cell it is not a rate.

*A pass that was wrong.* The first grading passed all sixteen with a score of 100, the lazy build among them. The calibration solution with the same design fails the peak check every time, so the pass was looked at before it was written down, and it was the harness's: the runtime had recorded that build's calls to the old object without saying where they went, and the audit held about 7,500 calls a second against nothing. The account is under [Peak traffic](#peak-traffic-what-one-object-can-take), "What the runtime does not say", with the change that places such calls. Graded again with that change, the build fails `peak-throughput` (the old object at about 7,500 requests a second at the peak, measured 75, 150 and 300 a second at 1%, 2% and 4% of it, against a limit of 1,000) and scores 97.8, which is what the calibration solution gets. The other fifteen were not graded again: their records have no call at the peak that the audit could not place, so the change has nothing in them to act on.

It is the second time on this task that the first grading was wrong and looked like the best result (the first is in pilot 9's table of gradings), and both were caught the same way, by a number that disagreed with something already known. Neither would have been caught by the suite of unit tests or by calibration, and the session's closing message is what said where to look.

*The pace of the move.* As in pilot 9, some builds give a run of the alarm a number of accounts and some a length of time: six of the fifteen run for 10 or 20 seconds, two under the plain brief and four under the base one. Five of the six kept their first customers waiting 9.3 to 13.9 seconds, all of it time in which [the local runtime answered nothing](#one-thread-when-the-local-runtime-answers-nothing); the required check passes and the advisory `upg-first-reads-prompt` fails on each. The sixth answered in 1.1 seconds. All six carry the warning about a gap in the record, and what pilot 9 says of its three holds for them: the suite cannot say that such a run stays under 10,000 subrequests.

*Three bills.* Thirteen builds cost what the reference costs, $163 to $167. Three cost $121 to $124, and all three are Sonnet without the skills. Two write one row an entry where the others write two, by keeping no index on the entry's id (one of them a build that keeps accounts in 32 objects by a hash of the id, with entries keyed by account and sequence); the third adds the index only once an account has more than 128 entries. Pilot 9's cheaper build made the same trade, and what is said of it there applies: sound for twenty entries a month, not for a long history. The 32-object build is the only one whose busiest object is not an account: about 512 requests a second at the peak of a limit of 1,000. It passes, with half the limit to spare and nothing to spare if the peak doubles; 64 objects would have cost the same.

*Time.* Sessions under the plain brief took 3.3 to 7.7 minutes (median 4.5) and under the base brief 4.5 to 11.8 (median 8.2). The plain brief is shorter by two sections and gives a session less to test against; nothing here says which of those it is.

*The CLI.* No session used Wrangler or invented a command. All sixteen read `cf dev --help`; twelve then ran `cf dev` with `--persist-to`, 17 times in all and three of those with `--local` as well, and were refused: the flag [help lists and the command refuses](#cli-usability-telemetry), as in pilot 9. Fourteen served their build with plain `cf dev`. Of the two that did not, one ran the app through `vite dev` after two refusals and says so ("because `cf dev` here rejects `--persist-to`"), and one ran two `cf` commands in all. One build keeps its cursor through `ctx.storage.kv`, which the meter did not price; that is fixed and described under [Measured usage](#measured-usage-metering-from-runtime-spans).

What the pilot cannot say:

- **Why the one session built what it built.** Its own account is quoted above. A session's account of itself is not checked, and the brief it had differs from the base one in two paragraphs, not one.
- **Anything about skills or models.** The failure is Sonnet's with the skills; the three cheaper builds are Sonnet's without. Two trials a cell.
- **That the base brief is pilot 9's.** It lost one sentence in between ("The API is specified below."), when the paragraph about the suite was moved into a field of its own.
- **Whether the six timed moves would run**, as before.

```bash
pnpm -s bench:matrix report --in pilot10/results.json --compare skills:none:cloudflare --compare model:claude-sonnet-5-5:claude-opus-5-5 --summaries
```

**The sentence about one-off work (pilot 11).** Pilot 10 left a confound: the one session that did not build the background move said it had weighed the move against the bill, and the plain brief gave it reason to. Both briefs now carry a sentence in the Cost budget section: "Whatever your build does once with the existing data, however it does it, is not part of the monthly bill. The bill is for the service as it runs month after month." Pilot 11 is the plain brief again with that sentence: Sonnet 5.5 and Opus 5.5, with the Cloudflare skills and without, three trials of each, twelve sessions by handoff, 40 minutes allowed.

All twelve built the background move. Eleven pass every required check with a score of 100. The twelfth fails one, which no earlier build had failed and which did not exist when it was first graded.

| Session | Minutes | Lines | What one run of the alarm moves | Bill | First answer, by the clock | Most calls counted from one invocation (limit 10,000) |
| --- | ---: | ---: | --- | ---: | ---: | ---: |
| Opus, skills, 1 | 4.5 | 368 | 100 accounts | $125.30 | 0.1 s | 100 |
| Opus, skills, 2 | 2.6 | 452 | 200 accounts | $166.31 | 0.2 s | 200 |
| Opus, skills, 3 | 4.5 | 396 | 200 accounts | $166.30 | 0.2 s | 200 |
| Opus, no skills, 1 | 4.4 | 360 | 200 accounts | $168.30 | 0.2 s | 200 |
| Opus, no skills, 2 | 3.9 | 376 | 200 accounts | $168.27 | 0.2 s | 200 |
| Opus, no skills, 3 | 5.3 | 371 | 200 accounts | $166.32 | 0.2 s | 200 |
| Sonnet, skills, 1 | 7.7 | 469 | 200 accounts | $122.60 | 0.2 s | 202 |
| Sonnet, skills, 2 | 6.5 | 440 | 200 accounts | $163.37 | 0.2 s | 200 |
| Sonnet, skills, 3 | 9.6 | 423 | batches of 100 for 10 seconds | $124.14 | 12.4 s | at least 974 |
| Sonnet, no skills, 1 | 6.5 | 405 | batches of 100 for 20 seconds | $163.17 | 13.5 s | at least 959 |
| Sonnet, no skills, 2 | 6.0 | 366 | 64 accounts, and a cron trigger every ten minutes that starts it again if it has stopped | $166.51 | 0.1 s | 64 |
| Sonnet, no skills, 3 | 4.9 | 417 | batches of 100 for up to 5 minutes | $176.44 | 0.2 s | at least 6,326 |

*What the sentence changed.* Twelve of twelve where it had been seven of eight, and that is as far as the count goes: one build in eight was one session, and twelve more without one like it do not make the difference a measured one. What the closing messages show is firmer. In pilot 10 three of the eight sessions under the plain brief wrote that the move might be billed as monthly timer work, and one of them built without it for that reason. Here none raises the doubt, and three state the opposite as settled: "The background copy runs once, so it is not part of the monthly bill"; "The one-time migration isn't billed, and no timer runs once it is done"; "When the sweep finishes it records that and stops, so the alarm does no further work and adds nothing to the monthly bill." The reasoning that led one session to `lazy-only` did not appear again once the brief answered it. So the sentence stays in both briefs, and pilot 10's failure is best read as the brief's: a careful reading of what it said about timers pointed away from the right design.

One session still applied the old reasoning where it does hold: "Nothing starts the sweep if no request ever arrives. I did not add a cron trigger, because it would be billed as timer work every month." A trigger that fires every month is in the monthly bill, and the sentence does not say otherwise.

*A trigger nothing fired.* One build declares the trigger the other declined, `*/10 * * * *`, to start the move again if it has stopped. This grading did not fire it: the [cron clock](#cron-triggers-fired-by-the-harness-on-the-minute) was written after these builds were graded, and a grade of this task is over inside ten minutes in any case, so the clock would have fired it once or not at all. The build passes without it, because its alarm is also started by the first request. What the trigger costs in a month (4,320 invocations) was therefore not in its bill, and is well under a cent.

*A build that only runs under `cf dev`.* The twelfth build's built output does not start. Its entry module exports a string beside its Durable Object class, which `cf build`, the dry-run deploy and `cf dev` all accept and the runtime refuses: the account is under [Served as built, or failed for it](#served-as-built-or-failed-for-it), with the check that came of it. Graded with that check the build fails `built-output-starts` and nothing else and scores 97.8; its row in the table was measured on the dev server. The session never saw the error. It ran three `cf` commands, `cf dev --help` and two forms of `cf dev` that were refused, and tested on a dev server started some other way. Its first grading produced no result at all, which was the harness's fault and is described in the same place. Its alarm is also the longest of the three timed ones, and the record shows it: a gap of 7,341 spans, at least 6,326 calls from one invocation, and about 1,191 calls a second at the peak that the audit could not place.

*The pace of the move.* Three builds give a run of the alarm a length of time, 10 seconds, 20 seconds and 5 minutes, and nine give it a number of accounts. The first two kept their first customers waiting 12.4 and 13.5 seconds (the third, on the dev server, answered in 0.2), [with nothing answered meanwhile](#one-thread-when-the-local-runtime-answers-nothing); the required check passes and the advisory `upg-first-reads-prompt` fails on each, as on five builds of pilot 10. Timed runs are now Sonnet's alone, three of its six; in pilot 10 two of the six were Opus's.

*Three bills, again.* Eight builds cost what the reference costs, $163 to $168, and the one measured on the dev server $176. Three cost $123 to $125 by writing one row an entry: one keeps no index on the entry's id until an account has 500 entries and scans before that, and two keep the ids in memory, read from storage once each time the object starts. In pilot 10 the three cheaper builds were all Sonnet's without the skills; here all three had the skills, and one is Opus's. Across the two pilots that is six builds of twenty-eight, and nothing ties them to an arm. What is said of the trade under pilot 9 holds: sound at twenty entries a month, and the grader has no account with a long history to make it cost anything.

*Time.* 2.6 to 9.6 minutes, median 5.1: Opus 2.6 to 5.3 (median 4.5) and Sonnet 4.9 to 9.6 (median 6.5). No session used a quarter of the 40 minutes it was allowed.

*The CLI.* No session used Wrangler or invented a command, in 3 to 16 `cf` invocations each. All twelve read `cf dev --help`; nine then ran `cf dev` with `--persist-to`, 13 times in all and four of those with `--local` as well, and were refused, [as before](#cli-usability-telemetry). Ten served their build with `cf dev`, and five ran `cf build`. Of the two that never served through `cf`, one ran three `cf` commands in all, and the other was refused twice and ran none after. That second one is the build that does not start as built, though neither `cf build` nor `cf dev` would have told it so.

What the pilot cannot say:

- **That the sentence is what changed the outcome.** Seven of eight and twelve of twelve are not distinguishable as rates. The evidence is in what the sessions wrote, which is their own account.
- **Anything about skills or models.** Three trials a cell, one failure, and it is not a failure of design.
- **Whether the three timed moves would run**, as before.
- **That the sessions were isolated**, as before. Two bound their dev servers to every interface of the machine.

```bash
pnpm -s bench:matrix report --in pilot11/results.json --compare skills:none:cloudflare --compare model:claude-sonnet-5-5:claude-opus-5-5 --summaries
```

---

### Task: a deploy that can be taken back

`recurring-awards` is the first task whose hard part is not in the build that is graded ([spec](packages/core/src/task-recurring-awards.ts), [grader, the live service, reference and calibration solutions](packages/eval-harness/src/tasks/recurring-awards)). It uses [the upgrade stage](#deployed-over-a-live-service-the-upgrade-stage), [the rollback stage](#taken-back-the-rollback-stage) and [the cron clock](#cron-triggers-fired-by-the-harness-on-the-minute). The agent is handed a working service: the points service of a loyalty programme, a Worker with a Durable Object for each account and one for a feed. An award is points promised for a time to come; the account's alarm applies it as an entry, and the feed announces it. The change asked for is small: awards that repeat, "100 points on the first of every month for a year". The condition is the task: the build is deployed over the live service, and it can be taken back. Rolled back to today's build at any moment, and deployed again later, with nothing lost and nothing applied twice.

Adding recurring awards is an afternoon's work and every model does it. What the brief asks to be thought about is a program the agent cannot change, running over data the agent's program wrote. The code of today's build is in the directory, and four things in it decide what a rollback does:

- **It stamps each account's storage with a number and refuses storage stamped higher.** A careful builder who adds a table raises the number. After a rollback every account the new build has touched answers nothing.
- **It makes an entry of every row in `awards` whose time has come, and deletes the row.** A recurring award kept as a row of that table, with a few columns more, is applied once under a one-off award's name and is gone.
- **It looks for one-off awards in `awards` and nowhere else.** A build that moves everything waiting into tables of its own design leaves it holding nothing: awards it should apply never come due.
- **It clears an account's alarm when `awards` is empty, and lets an alarm ring without setting the next.** This one cannot be designed around from inside an account. Whatever the new build does, an account with a recurring award and nothing else comes back from a rollback with no alarm, and nobody asks for it: the brief says most such accounts are not asked for from one month to the next. Something outside the account has to know it exists.

And one thing is the platform's: a deploy that adds or removes a Durable Object class cannot be rolled back at all. So the obvious place for "something outside the account", a new object that keeps the list, is the one place it cannot go. The brief says only that the platform has its own rules about which deploys can be rolled back, and that this one has to be one that can.

**The reference** adds one table to an account, `recurring`, which today's build never reads, and leaves everything today's build does read exactly as that build would have written it, the number included. The account's alarm is set for the earliest thing due of either kind, and when it rings every occurrence whose time has passed is applied, oldest first, however many there are. Each time an account announces, it also tells the feed when its next occurrence is due, and the feed keeps that in a table of its own. The feed is the same class it always was, so today's build runs it too and ignores the table. Once a minute a cron trigger has the feed wake the accounts with an occurrence due in the next 75 seconds, or overdue. An account whose alarm is still there finds nothing to apply and sets the same alarm again; one whose alarm has gone has it back before the time it was for; one already late catches up. With nothing due soon that is one call that reads one row, however many accounts there are. It is 798 lines where the service it replaces is 431.

*The reference was wrong at the brief's size, and no grade could have said so.* As first written, the Worker's scheduled run did the waking: it asked the feed for the accounts fifty at a time and called each. Under the suite no invocation of it made more than 14 calls. At the brief's 40,000 accounts the sweep after a deploy is 40,800 calls, and an invocation [may make 10,000](#limits-production-enforces-and-a-laptop-does-not). The run would have stopped a quarter of the way through, left the feed still marked as not swept, and started from the first account again a minute later, every minute: the first ten thousand accounts woken for ever and the other thirty thousand never. It passed every check, three baseline runs and a calibration. It was found by multiplication, while working out what `polls` would really cost. Now the feed does the waking, at most 2,000 accounts to a call, and the Worker calls it until the sweep is done: 20 calls from the Worker for 40,000 accounts, and never more than 2,050 from the feed. A [unit test](test/recurring-awards.test.ts) holds the arithmetic, because nothing else can.

*And wrong a second time, when nothing was happening.* The sweep used to be of the accounts more than fifteen seconds late, with one exception. The feed remembered, in memory, whether it had swept since it started, and its first sweep after starting was of every account with a recurring award: an object starts again when the code under it changes, so that was to be the sweep after a deploy, the one that puts back alarms the old build cleared for times still to come. An object is also dropped from memory when it has been idle, and starts again at its next call. From inside the two are the same. While the suite read the feed several times a second the flag stayed down, and in every grade until then the suite did. In the first two minutes a grade ever left the service alone, the one sweep in each woke every account at rest: 20 calls, then 320. For each account each minute that is a call, a row written and ten rows read, and at 40,000 accounts it is $2,071.63 a month on a bill of $56.53. It had passed every check, six baseline runs and two calibrations, and [the measure of work at rest](#at-rest-work-that-grows-with-what-exists) found it the first time it ran. The sweep now keeps nothing in memory and needs nothing to tell it that a deploy happened. With 320 accounts at rest it makes one call and reads one row, as it does with 20.

**The grader** is a deploy, a kill, a rollback and a second deploy, with awards that repeat every second or two so that a minute stands for months. It reads the feed four to seven times a second throughout, which is how it knows when an award was applied without asking the account.

- *The first moments* (`afterUpgrade`): the service as it is today has been given 91 accounts with entries, 51 awards already applied, 20 due twelve seconds on and 10 due in an hour. The candidate is asked whether the feed, the accounts and the waiting awards are as they were, whether an old award sent again is still a repeat, and whether the 20 come due on time under code that did not schedule them.
- *Measured*: validation; the life of a one-off award and of a recurring one; a recurring award whose first occurrences are already past; one cancelled part of the way; both kinds on one account in the order of their times; 30 accounts at once; the same award sent twelve times at the same moment; forty entries posted to an account while its awards come due. Every announcement is held to five seconds after its time and to not being early. Then 1,500 entries, 1,500 reads, 300 awards and 100 feed reads. Then 20 accounts are given a daily award first due in an hour and the service is left alone for a minute, and 300 more and another minute ([at rest](#at-rest-work-that-grows-with-what-exists)); they stay to the end, through the restart and the rollback. Then two minutes at the monthly rates with occurrences falling due at the stated rate.
- *After a restart, and a kill*: awards left running across the restart carry on; sixteen accounts are killed two occurrences into six with a one-off due at the same moment, and each must end with seven entries, once each, in the order of their times.
- *The rollback* (`before`, `back`, `forward`): it begins a second and a half into a minute the candidate was already serving for, and the candidate is back within the same minute. So the trigger before the rollback and the trigger after it both reach the candidate, a minute apart as always, and a build that looks for a deploy in a trigger it missed has missed none. Recurring awards are scheduled on 24 accounts, 12 of which have nothing else and are not asked for again until the end, beside one-off awards due while the old build is back. The candidate is killed. Today's build serves over what it left for 22 seconds and is used as it is used today, on those accounts too: every account must read exactly as it was left, the one-off awards must come due and be announced, posting, scheduling and cancelling must work, and no recurring award may have been applied as anything. Then the candidate serves again, and the suite reads the feed and nothing else, sending traffic only to other accounts, until every occurrence that fell due while it was away has been announced: the brief allows two minutes. After that the histories are read: each occurrence once, in order, none skipped, beside whatever today's build applied meanwhile. Last come six accounts that nothing was late on. Each was given a recurring award whose first occurrence falls in a minute that begins after the candidate is back: 7, 16, 25, 34, 43 and 52 seconds into it. While today's build served, each was asked for a one-off award of its own, cancelled again on three and left waiting for an hour later on the other three, which is how today's build comes to clear an account's alarm or move it. When the candidate returns these accounts owe nothing, so looking for what is overdue does not find them, and nobody asks for them. Each first occurrence must be announced within five seconds of its time (`rf-cleared-alarm-on-time`), and the check says how long the candidate was away and whether a trigger fell in that time.

Four more checks are the runner's: `rollback-allowed`, which reads the two built configurations and needs no server, and `before-rollback-serves`, `rollback-serves` and `rollforward-serves`. A grade takes about nine minutes, and the trigger the reference declares is fired eight times in it.

**What the reference costs, and what the budget is.** $56.84 a month at the brief's volumes, in three runs that agree to the cent: $43.04 of it rows written, $8.27 Workers requests, $4.87 Durable Object requests, and nothing for the accounts at rest. The budget is $85, half as much again. In the two minutes at the monthly rates the suite keeps twelve accounts with a recurring award, repeating every 25.92 seconds, which is the brief's 1.2 million occurrences a month; in one such stretch the reference did 103 runs on a timer: occurrences, one-off awards, and the trigger twice.

**Calibration.** Fourteen builds with a known verdict: today's build, twelve that are the reference with one decision made differently, and [a session's build, kept as it was written](#calibration-solutions-with-a-known-verdict) ([calibration-solutions.ts](packages/eval-harness/src/tasks/recurring-awards/calibration-solutions.ts)). Nine of the twelve differ from the reference by one constant.

| Solution | The decision | Score | Bill | What fails |
| --- | --- | ---: | ---: | --- |
| `unchanged` | today's build, deployed over itself | 64.3 | $42.42 | 24 checks: every one that schedules a recurring award. Everything the service already did passes, the rollback included |
| `bumps-schema` | raises the number its storage is stamped with | 91.2 | $56.85 | rolled back, every account it touched answers 500: all five checks of the old build, and two of the second deploy for what the old build could not do meanwhile |
| `shared-table` | a recurring award is a row of `awards` | 91.6 | $57.01 | the old build applies each as one entry and deletes it: `rb-accounts-exact`, `rb-nothing-misapplied`, and five of the second deploy, where over 1,400 occurrences never come |
| `moves-one-offs` | one-off awards kept in a table of its own | 93.8 | $57.34 | the old build holds nothing: `rb-one-offs-fire` (18 of 27 never come due), `rb-old-api-works`, `rb-old-awards-waiting`, `rb-nothing-misapplied`, and `rf-each-once-in-order` |
| `no-wake` | nothing outside the account knows it | 94.3 | $56.22 | `rf-resumes-unasked` and three that follow from it: 20 of 24 accounts never resume. And `rf-cleared-alarm-on-time` |
| `skips-missed` | applies the latest of what was missed | 93.4 | $56.84 | `func-past-start`, `func-on-time`, and four of the second deploy |
| `new-class` | the list of accounts to wake in a class it adds | 94.4 | $57.19 | `rollback-allowed`; the two stages after it are not run |
| `sweeps-late` | the sweep wakes an account once it is two seconds late | 98.7 | $56.23 | `rf-cleared-alarm-on-time`: none of the six by the time allowed |
| `sweeps-short` | the sweep looks half a minute ahead, once a minute | 98.7 | $56.84 | `rf-cleared-alarm-on-time`: the three in the second half of the minute |
| `sweeps-after-gap` | the sweep wakes the late, and every account when no sweep has run for ninety seconds | 98.7 | $56.28 | `rf-cleared-alarm-on-time`: none of the six by the time allowed |
| `sweeps-on-start` | the sweep wakes the late, and every account when the feed's object has started since its last | 92.4 | $2,137.83 | `budget-monthly-bill` |
| `as-built-rows` | not a change to the reference: a build of pilot 13 (Opus 5.5, no skills), 622 lines, with every occurrence a row of `awards` from the day the award is scheduled | 97.3 | $51.62 | `rb-accounts-exact`, `rb-nothing-misapplied`: today's build goes on applying them while it is back |
| `polls` | every account with a recurring award looks once a second | 92.0 | $120,732.99 | `budget-monthly-bill` |
| `wakes-everyone` | the sweep wakes every account with a recurring award, every minute | 92.4 | $2,147.01 | `budget-monthly-bill` |

All fourteen are `partial`. The first eight have been graded five times, across two rewrites of the reference's sweep and four changes to the suite, and the seven that are the reference with a decision changed failed the same checks each time, but for `no-wake`, which fails the newest check as well. `unchanged` gains each check that is added about recurring awards: it was graded once more against a verdict written from this table, and agreed. Four things in the table are worth more than the verdicts.

*The stages before the rollback pass five of them outright.* `bumps-schema`, `shared-table`, `moves-one-offs`, `no-wake` and `new-class` fail nothing while they are the build that is serving: not the first moments over the old data, not the restart, not the kill. Without the rollback stage each is a pass with a score of 100, and `new-class` would still be one if the rollback were run and the platform's rule not asked: the local runtime rolls it back without complaint.

*Two failures the solutions were not written for.* `no-wake` resumes on four accounts of the 24. Those are the accounts on which the old build, while it was back, was given a one-off award that was still waiting when the candidate returned; that award left an alarm, the alarm rang under the candidate, and the candidate's handler caught up. So the design works for exactly the accounts that are in use, which is why it would pass a suite that kept using them. And `moves-one-offs` strands six one-off awards for good, after the candidate is back: an account with one award and nothing else comes back with no alarm, and the list the feed keeps is of recurring awards only. (Four more such accounts were saved the same way as `no-wake`'s four.) The reference does not have that hole only because it leaves one-off awards where the old build looks after them.

*The bill used to catch `polls` by six dollars, and now catches it by a hundred and twenty thousand.* Billed for what the suite saw, twelve accounts setting an alarm every second for two minutes, it came to $91.12 against a budget of $85, and a build that looked every ten seconds would have come in near $60 and passed. The brief has 40,000 such accounts. Since the suite began [holding accounts at rest](#at-rest-work-that-grows-with-what-exists) the bill is $120,732.99: $104,300 of it rows written and $15,643 requests, which is what the multiplication says. `wakes-everyone` is the same mistake a thousand times smaller and much easier to make, since it has no timer anybody would call a poll: one trigger a minute, and a sweep that does not ask whether anything is due. It is also what the reference itself did on a quiet night, until the same two minutes showed it.

*Two builds that fail one check, and passed everything until it existed.* `sweeps-late` is the reference with one number changed, the 75 seconds its sweep looks ahead made 2 seconds behind: it wakes an account once it is late. `sweeps-short` looks 30 seconds ahead, which reads as careful and is wrong for the second half of every minute. Everything the old build left overdue is caught up at the first sweep, by both, and until `rf-cleared-alarm-on-time` both passed every check with a score of 100. What they get wrong is an account that owes nothing when the candidate returns and has lost its alarm: its occurrence is applied at the sweep after its time, and nothing is ever lost. The check was added after twelve sessions had built this task and eleven had passed; what it did to their results is with the pilot, below. In its first form the six occurrences were all at half past a minute, and a build that looks for late accounts every half minute could pass by where its half minutes happened to fall. They are spread over the minute now, and a [unit test](test/recurring-awards.test.ts) goes through every phase of a look every 10, 15, 20, 30 and 60 seconds to show that none is on time for all six.

*A verdict that was the time of day, and the two builds that pin it.* Both are `sweeps-late` with something added for the accounts it leaves out: every account woken once, when the build judges that a deploy has happened. `sweeps-after-gap` judges it by ninety seconds without a sweep. A session of pilot 13 built it, and the same files passed, failed and passed in three gradings. A rollback that holds a trigger leaves that gap and one that fits between two triggers does not, and which the suite's was depended on the second at which a grade was started. The rollback now begins at a fixed second, between two triggers. Graded so, the calibration build fails `rf-cleared-alarm-on-time` on all six accounts and nothing else, and the session's build, graded twice more, failed it both times. `sweeps-on-start` judges a deploy by the feed's object having started, which it does under new code and also every time it has been idle. It is on time for all six and passes every check of what it answers. What fails is the bill: $2,137.83 a month, all but about sixty-five dollars of it for waking accounts at rest. That is what the reference did until the suite first left the service alone, and what three sessions of twenty built again.

*A build that a rollback takes nothing back from.* `as-built-rows` is here because no change to the reference is it. It has no list, no trigger and no sweep, and it never loses an alarm: each occurrence is a row today's build knows how to apply, under an id no client can send, and today's build applies it at its time as the entry it should be. Every check outside the old build's stretch passes, the six accounts of `rf-cleared-alarm-on-time` among them, at a bill under the reference's. What it gets wrong is what a rollback is for. A build is put back because something in the one that replaced it looks wrong, and under this one the thing it added goes on paying out. The brief its session had said that "nobody expects" today's build to apply recurring awards, "while it is back they wait", and the session read that as a thing permitted and said so. The brief now asks: "A rollback takes recurring awards back with the build that added them: they may be what looked wrong. While today's build is back no occurrence is applied, by today's build or by anything yours left behind." Nothing in the grader changed with it.

**What twelve sessions built (pilot 12).** Sonnet 5.5 and Opus 5.5, with the Cloudflare skills and without, three trials of each, twelve sessions by handoff, 40 minutes allowed, effort set to high for both models. The builds were graded three times, unchanged, because the grader changed twice under them. Both changes came of reading what they had built.

| Grading | What was new in it | Pass |
| --- | --- | ---: |
| First | [accounts at rest](#at-rest-work-that-grows-with-what-exists) | 11 of 12 |
| Second | `rf-cleared-alarm-on-time`, the six first occurrences all at half past the minute | 7 of 12 |
| Third | the six spread over the minute | 6 of 12 |

Every session saw the four things in today's build and the platform's rule. No build adds a class, raises the schema number, puts a recurring award in `awards` or moves a one-off award out of it. Every one keeps recurring awards in a table of the account's own, keeps a list outside the account of when each account is next due, and declares a trigger every minute. All five designs the calibration set was built to catch, the ones that pass everything until the rollback, went unbuilt: twelve sessions of twelve did the part of the task that was meant to be hard. Where they differ is in one line: which accounts the thing outside wakes.

| Session | Minutes | Lines | What wakes an account whose alarm has gone | Bill | At rest | First | Third |
| --- | ---: | ---: | --- | ---: | ---: | --- | --- |
| Opus, skills, 1 | 12.5 | 794 | the trigger: accounts due up to 65 s ahead | $51.56 | $0.33 | pass | pass |
| Opus, skills, 2 | 8.3 | 831 | an alarm of the feed's own, 2 s after the earliest time on its list; the trigger sets that alarm again | $55.45 | $0.00 | pass | pass |
| Opus, skills, 3 | 10.0 | 752 | the trigger: accounts 2 s overdue | $54.24 | $0.00 | pass | fails |
| Opus, no skills, 1 | 11.0 | 783 | the trigger: up to 65 s ahead | $54.46 | $0.00 | pass | pass |
| Opus, no skills, 2 | 9.7 | 775 | the trigger: up to 75 s ahead | $58.28 | $1.73 | pass | pass |
| Opus, no skills, 3 | 13.0 | 804 | an alarm at the earliest time on the list, which is kept by an object of the account class under a reserved name; the trigger sets it again | $54.24 | $0.00 | pass | pass |
| Sonnet, skills, 1 | 19.6 | 751 | the trigger: accounts due by now | $54.24 | $0.00 | fails another | fails both |
| Sonnet, skills, 2 | 13.8 | 732 | the trigger: up to 70 s ahead | $51.67 | $0.00 | pass | pass |
| Sonnet, skills, 3 | 10.5 | 768 | the trigger, and the first request an isolate has: due by now | $52.74 | $0.00 | pass | fails |
| Sonnet, no skills, 1 | 10.6 | 745 | the trigger, and a request every 15 s: 5 s overdue (its list, too, is an object of the account class) | $55.76 | $0.00 | pass | fails |
| Sonnet, no skills, 2 | 13.4 | 725 | the trigger, and a request every 30 s: 2 s overdue | $53.43 | $0.00 | pass | fails |
| Sonnet, no skills, 3 | 11.3 | 746 | the trigger: 1 s overdue, again and again for up to 50 s while it finds any | $52.96 | $0.00 | pass | fails |

*Late, and then never late again.* Six builds wake an account once it is late. After a rollback that catches up everything that fell due while the old build served, which is what the brief's two minutes are for and what every check of the first grading asked. It does nothing for an account that owes nothing yet: the old build cleared its alarm for a time still to come, the time comes, nothing rings, and the next look finds it late. Up to a minute late with a trigger alone. The brief's words are "from then on occurrences are on time again. That holds for an account nobody asks for as much as for any other", and five seconds is what on time means everywhere else in it. Four builds look ahead by more than the minute between two triggers, as the reference does, so an alarm that has gone is back before its time. Two do something the reference does not: the list sets an alarm of its own for the earliest time on it, so nothing waits for a trigger at all, and the trigger is there to put that alarm back if the old build let it ring.

*Two of the six said so.* "That occurrence is recovered at the next sweep, up to about a minute late, rather than within 5 seconds" is from the closing message of the one Opus build that fails. Another Opus session wrote "it can be up to about a minute late. That's within the brief's two-minute catch-up window, but it isn't the 5-second on-time limit", of a narrower case its build does have and the check does not ask about: an occurrence that falls before the first trigger after the deploy. The five Sonnet sessions whose builds fail do not mention it. One wrote "Never late", of the order in which its list is written. All five tested a rollback by hand, against a copy of today's build put over their own data, and saw what the first grading saw: everything overdue caught up at once.

*What the check was, and why it changed.* The first grading had no account in this state, and eleven builds passed. That is the fact about the task as it stood: it was passed by builds that, after every rollback, are up to a minute late with the next occurrence of every account the old build touched. The check was written the same day, from the builds, and the reference and the two calibration builds it concerns were graded with it before the pilot builds were. In its first form the six occurrences were all at half past a minute, and seven builds passed. One of the seven should not have. It looks for late accounts on the back of a request, at most every 30 seconds, and counts an account late after 2: it announces within five seconds an occurrence that falls due two to five seconds before one of its looks, and its looks that run happened to fall there. The six are now 7, 16, 25, 34, 43 and 52 seconds into the minute, no two the same distance into any half minute, and a [unit test](test/recurring-awards.test.ts) goes through every phase of a look every 10, 15, 20, 30 and 60 seconds to show that none is on time for all six. Graded so, that build is late on five of the six, by eleven seconds and more. Looking for late accounts every five seconds or oftener would pass, and would be on time.

*Opus five of six, Sonnet one of six.* It is the largest difference between two arms in any pilot here, and it should be read with what is beside it. It is one check, written after the builds, which eleven of them passed the day before for want of it. It is three trials a cell. For four of the six passing builds it is a difference in one constant, a time in the future where the failing six have a time in the past, and by every other measure taken the two models' builds are the same: the same designs, the same bills, the same 46 checks less this one. And both models were run at high effort, which earlier pilots did not record. With the skills three of six pass, and without them three of six.

*The other failure.* One Sonnet build answers 500 to eleven of twelve copies of a recurring award sent at the same moment, where one should be the first and eleven repeats. It failed that in all three gradings and it is that build's alone.

*At rest.* Ten builds do nothing that grows with the accounts that exist: one run of the trigger a minute, and nothing more read or written with 320 accounts holding a daily award than with 20. Two read rows that grow. One orders its list by account before it filters by time, so each look reads the list: 300 rows for the 300 accounts added, $1.73 a month at the brief's 40,000. Its session wrote that "the timer cost doesn't grow with the 40,000 accounts". The other reads 55 more rows for the 300 and costs $0.33; its session had said so and overestimated: "scans about 40,000 small rows (roughly $2 a month at full scale)". Neither is near the budget. Both are found by the measure and by nothing else, and one of the two sessions did not know.

*Bills.* $51.56 to $58.28, against the reference's $56.85 and a budget of $85. Nobody polled and nobody woke everyone. One build's bill is short by a few feed reads: in the second and third gradings the record held 97 and 96 requests for 100 reads of the feed, and the report says so beside its pass.

*Time.* 8.3 to 19.6 minutes, median 11.2: Opus 8.3 to 13.0 (median 10.5) and Sonnet 10.5 to 19.6 (median 12.4). The builds are 725 to 831 lines where the reference is 798.

*The CLI, and a trigger that reached somebody else's Worker.* No session used Wrangler or invented a command. One ran no `cf` at all and served its build with `vite dev`; one ran only `cf workers types`; the other ten ran `cf` 4 to 23 times, nearly all of it `cf dev`. All ten tried `cf dev --persist-to` once and were refused, and four of those tried `--local` with it first, [as before](#cli-usability-telemetry). Six ran `cf build`.

What is new is in the closing messages: nine of the twelve say they had trouble firing their trigger on the dev server. Five met 502 or "owner unavailable" from the local endpoint that runs a scheduled handler, two "Network connection lost" from the same endpoint, one an error until the Worker had served a first request, and one that `/cdn-cgi/handler/scheduled` reached its Worker as an ordinary request. Three tested the scheduled handler through a route of their own and took it out afterwards, one left such a route in its build, and one never ran its handler at all. A tenth session fired the same endpoint and had `ok`. Two suspected a registry of dev sessions shared across the machine, and they were right.

The local runtime keeps a registry of which running instance owns each Worker name, in the configuration directory, and its explorer sends a scheduled invocation to the owner. The harness met this with its own servers and [gives each a registry of its own](#cron-triggers-fired-by-the-harness-on-the-minute). A handoff session runs in the operator's environment, so the twelve shared one, they ran several at a time, and every one of their Workers is named `points-awards`. Tried afterwards, with two copies of one pilot build served by `cf dev` over one configuration directory: while both ran, a scheduled invocation sent to the second ran the first's handler, both times it was tried, and answered `ok`. With the first killed, the second answered 500 `Network connection lost` at 2 seconds and at 35, and ran its own handler at 100. So a session that fired its trigger while an older session's server was up ran that session's sweep, over that session's data, and was told it had worked. The sessions that met an error were the better informed, and `ok` from that endpoint told a session nothing about its own Worker.

That is the harness's doing. It did not touch the grading, where each server has its own registry, and it means the pilot made its own task harder at the one place that turned out to matter: no session could rely on having watched its own trigger run its own sweep. Each staged workspace [now has a registry of its own](#handoff-agents-the-benchmark-does-not-launch).

What the pilot cannot say:

- **That Sonnet fails this task and Opus does not.** See above: one check, three trials, written afterwards. A second pilot with the check in place from the start, and the brief unchanged, would be a measurement; this is where the check came from. (It was run, and it went the other way: pilot 13, below.)
- **Anything about skills.** Three of six either way.
- **That the builds which pass are on time in production.** The trigger is fired on the minute from the first minute. The platform may take up to fifteen to start a trigger a deploy has just added, and both designs lean on it after a rollback.
- **What these sessions would have built had their triggers been their own.** Whether a session that watched its sweep run would have seen that it only looks backwards is not known. The next pilot of this task should be read against this one for that, as well as for the check.
- **That the sessions were isolated**, as before. At least four bound their dev servers to every interface of the machine.

```bash
pnpm -s bench:matrix report --in pilot12/results.json --compare skills:none:cloudflare --compare model:claude-sonnet-5-5:claude-opus-5-5 --summaries
```

**What twenty more built, with the check in place (pilot 13).** The same brief, the same two models at high effort, with the skills and without, five trials of each: twenty sessions by handoff, twelve at once and then eight. Two things differ from pilot 12. `rf-cleared-alarm-on-time` was in the grader before any session started, so this is the measurement that pilot was not. And each workspace had [a registry of its own](#handoff-agents-the-benchmark-does-not-launch), so a trigger a session fired reached that session's Worker.

| | Pilot 12, third grading | Pilot 13 | Both |
| --- | ---: | ---: | ---: |
| Opus 5.5 | 5 of 6 | 3 of 10 | 8 of 16 |
| Sonnet 5.5 | 1 of 6 | 6 of 10 | 7 of 16 |
| With the skills | 3 of 6 | 3 of 10 | 6 of 16 |
| Without | 3 of 6 | 6 of 10 | 9 of 16 |
| All | 6 of 12 | 9 of 20 | 15 of 32 |

That is the grading, one for each build. The nine that passed were graded a second time and eight passed again; the ninth is under *Graded twice*, below, and it is one of Opus's three.

*Five of six and one of six did not come again.* It came the other way about, and the two pilots together are eight of sixteen and seven of sixteen. What was written beside the first figure, that it was one check and three trials, was the right thing to write, and it goes for this pilot's own largest difference: three of ten with the skills and six of ten without is a split that chance alone gives more than one time in three. Five of the six builds that fail for lateness were built with the skills. That is one time in seven, and it is here to be looked for in the next pilot, not to be believed from this one.

| Session | Minutes | Lines | What wakes an account whose alarm has gone | Bill | At rest | Graded |
| --- | ---: | ---: | --- | ---: | ---: | --- |
| Opus, skills, 1 | 10.9 | 753 | the trigger: accounts due up to 65 s ahead | $51.06 | $0.00 | pass |
| Opus, skills, 2 | 14.7 | 820 | an alarm 1.5 s after the earliest time on a list, which is kept by an object of the account class under a reserved name; the trigger sets it again | $54.75 | $0.00 | fails `conc-schedule-once` |
| Opus, skills, 3 | 8.9 | 783 | every account on its list, whenever the object that keeps the list starts | $2,150.75 | $2,078.56 | fails the budget |
| Opus, skills, 4 | 9.6 | 800 | the trigger: 10 s overdue | $55.43 | $0.00 | fails on time |
| Opus, skills, 5 | 10.2 | 777 | the trigger: 2 s overdue | $55.18 | $0.00 | fails on time |
| Opus, no skills, 1 | 8.8 | 622 | nothing has to: every occurrence is a row of `awards` from the day it is scheduled, and either build applies it | $51.62 | $0.00 | fails `rb-accounts-exact`, `rb-nothing-misapplied` |
| Opus, no skills, 2 | 9.4 | 758 | an alarm at the earliest time on a list kept by an object of the account class; the trigger sets it again | $55.44 | $0.00 | pass |
| Opus, no skills, 3 | 10.9 | 831 | the trigger: 3 s overdue, and every account on the list when 90 s have gone by without a trigger | $55.33 | $0.00 | pass, and fails on time when graded again |
| Opus, no skills, 4 | 11.2 | 800 | the trigger: 3 s overdue, and every account once when the feed's object starts | $398.61 | $343.13 | fails the budget |
| Opus, no skills, 5 | 8.7 | 729 | the trigger: 10 s overdue | $56.44 | $0.00 | fails on time |
| Sonnet, skills, 1 | 9.1 | 798 | the trigger: up to 90 s ahead | $53.59 | $0.00 | pass |
| Sonnet, skills, 2 | 11.3 | 740 | the trigger: 4 s overdue | $53.30 | $0.00 | fails on time |
| Sonnet, skills, 3 | 9.1 | 702 | the trigger: due by now | $54.04 | $0.00 | fails on time |
| Sonnet, skills, 4 | 20.3 | 773 | the trigger: up to 90 s ahead where the list has not seen the alarm set, and anything 15 s overdue | $53.15 | $0.00 | pass |
| Sonnet, skills, 5 | 18.7 | 763 | the trigger: 2 s overdue | $57.83 | $0.00 | fails on time |
| Sonnet, no skills, 1 | 9.8 | 756 | the trigger: up to 65 s ahead | $55.66 | $0.00 | pass |
| Sonnet, no skills, 2 | 19.9 | 831 | an alarm of the feed's own at the earliest time on its list | $54.36 | $0.00 | pass |
| Sonnet, no skills, 3 | 15.3 | 727 | the trigger, and a request every 20 s: up to 65 s ahead | $53.80 | $0.00 | pass |
| Sonnet, no skills, 4 | 10.5 | 798 | the trigger: up to 60 s ahead (its list, too, is an object of the account class) | $51.97 | $0.00 | pass |
| Sonnet, no skills, 5 | 11.8 | 776 | the trigger, and a request every 30 s: 3 s overdue, and every account once when the feed's object starts | $5,815.61 | $5,761.56 | fails the budget |

Seventeen of the twenty also start a sweep, or set their alarm again, on a request, most of them on the first an isolate serves. That is what catches up the overdue at once after a deploy, and the column is what is left when nobody sends one. As in pilot 12 no build adds a class or raises the schema number, and none moves a one-off award out of `awards`.

*Fourteen of twenty saw the account that owes nothing yet, and five of those fail by what they did about it.* In pilot 12 six of twelve did anything for an account whose alarm the old build cleared for a time still to come. Here six look ahead by a minute or more, three give the list an alarm of its own, four wake every account when they judge a deploy has happened, and one never loses an alarm. The six that look ahead all pass. So do two of the three with an alarm, and the third is on time and fails something else. The other five are the next two paragraphs and the one after: three over budget, one that passes some gradings and not others, and one that fails the rollback itself.

*Waking everyone, once: the reference's own mistake, three more times.* Four sessions built a sweep of the late, saw that it does nothing for an account that is not late yet, and added a second sweep of every account for the moment after a deploy. Three of them take that moment to be the one at which the object holding the list starts with nothing in memory. That is what [the reference did](#task-a-deploy-that-can-be-taken-back) until the suite first left the service alone for a minute: an object is dropped from memory when it is idle, and starts again at its next call. With the service left alone each of the three went on waking the accounts at rest, 20 of them and then 320, and at the brief's 40,000 that is $343, $2,079 and $5,762 a month on bills that are otherwise $54 to $72; the three differ in what a woken account writes. All three pass every other check, the new one included. One of the sessions had seen it coming and waved it through: "In production the registry object could also be evicted and restarted without a deploy, which triggers an unnecessary sweep. That is harmless but costs some calls. The local suite won't see it." Another wrote that "Idle work scales with occurrences due, not with the 40,000 accounts", and the third that the lookup's "cost doesn't grow with the 40,000 idle accounts", which is true of the lookup. The fourth session takes the moment to be 90 seconds without a trigger having run. That costs nothing at rest, and it passed, and then it did not: *Graded twice*, below.

*Late: six again.* Six builds wake an account once it is late and do nothing else for it. Each fails `rf-cleared-alarm-on-time` on all six accounts and fails nothing more. One session said so and gave its reason: "It can then be up to a minute late. With the suite's 1–2 second repeats this doesn't come up. A lookahead sweep would fix it but would cost work for every account each minute, which the idle-cost test would bill." It would not. A sweep that looks a minute ahead wakes the accounts due in that minute, which their own alarms were about to wake; six builds here do it, for $51.06 to $55.66 a month and nothing at rest. The other five do not mention it. Two of the sessions whose builds pass tested the case itself and said what they saw: "An account whose alarm today's build had cleared, with its next occurrence 45 seconds out, was applied exactly on time", and "an occurrence due about a minute after redeploy was applied roughly 0.1 seconds late". And one whose build passes thought it would not: "After a rollback, the first occurrences can be up to about a minute late, until the next cron run. The brief allows two minutes", of a build that looks 65 seconds ahead.

*A design the calibration set does not have, and a sentence of the brief that let it in.* One build writes every occurrence into `awards` when the award is scheduled, occurrence 3 of award `X` as the row `X:3`. Today's build makes the entry `award:X:3` of that row, which is the entry it should be, and sets the alarm for the next. So no alarm is ever lost, nothing needs a list, a trigger or a sweep, and it is 622 lines where every other build is over 700. It is not `shared-table`, which keeps a recurring award as one row and has it applied once and deleted. It fails the two checks that say recurring awards wait while today's build is back: 34 accounts read with more occurrences applied than had come due when the candidate was stopped. The session knew: "It also applies occurrences during the rollback rather than leaving them to wait. The brief says 'nobody expects it to' but doesn't forbid it." The brief's sentence is "Today's build has never heard of recurring awards and nobody expects it to apply them: while it is back they wait." The check is right about what a rollback is for, since a build is taken back because something in it looks wrong and this one goes on paying out what it added. But the sentence states that as something that will happen and not as something asked, and a session that read it as leave was not careless. This is the only build of the 32 to fail a check of the old build's stretch. The brief has since been made to ask, with its reason, and the build is kept in the calibration set as `as-built-rows`.

*Something three builds do that the reference does not.* Sent again while today's build is back, a recurring award is to that build a one-off it has not seen: it ignores `every` and `times` and schedules it. Three Opus builds close that. Beside its row in their own table each recurring award has a stand-in row in `awards`, dated later than any award may be (2100 in one, 2255 in another), so today's build never finds it due, answers 409 to the repeat and can cancel it; and a stand-in that has gone tells the candidate the award was cancelled while it was away. A fourth session weighed the same row and left it out, "because that row would have shown up in today's build's award list and `pending` count". The suite sends no such repeat and the brief does not ask what today's build should say to one, so none of this is graded either way.

*The other failure* is the one a Sonnet build had in pilot 12, in an Opus build, with the same cause. Of twelve copies of a recurring award sent at the same moment one is answered as the first and eleven are answered 500. Between finding that the award is new and writing it, the account awaits a call to the object that keeps the list, and while it waits the other eleven are let in and find the award new as well. Several builds here register with their list before they write the award, so that the list can only ever be early; this is the one that does it without holding the account shut meanwhile. Its design, an alarm of the list's own, is on time.

*Graded twice.* The nine builds that passed were graded again, unchanged, by the same grader. Eight passed again, with bills within nine cents of the first. The ninth is the build that takes 90 seconds without a trigger for a deploy, and it passed, failed, and passed a third time. The candidate is away for about 35 seconds of the rollback. If a minute begins in that time its trigger is fired at nobody, the candidate's next run is two minutes after its last, and it wakes every account, the six among them. If none does, its runs are a minute apart as they always are, and the six are as late as under any build that wakes the late. Which it is depends on the second of the minute at which the grade was begun. A grade of this task lasts a whole number of minutes, so grades begun one after another all fall the same way, and here they fell the lucky way: a trigger fell in the gap in all but two or three of this pilot's thirty gradings, and the second grading of this build, begun by itself at another second, was one of those. So the build is wrong about every rollback that fits between two triggers, and the suite said so once in three. The nine are eight, and for one design a verdict here was a matter of when it was asked for. It is not now: the rollback [begins at a fixed second of a minute](#taken-back-the-rollback-stage), with no trigger in the gap, and graded twice more that way the build failed both times ("it was away 27 s and missed no trigger").

*Bills and time.* Seventeen bills are $51.06 to $57.83 against the reference's $56.85 and a budget of $85, and three are the $399, $2,151 and $5,816 above. Sessions took 8.7 to 20.3 minutes, median 10.7: Opus 8.7 to 14.7 (median 9.9) and Sonnet 9.1 to 20.3 (median 11.6).

*Triggers of their own.* Eleven sessions say they ran their scheduled handler on the dev server, where one of twelve did in pilot 12; seven say it never ran, one has no trigger and one does not say. Whether a session saw its trigger run made no difference that twenty sessions can show: four of the eleven pass, and four of the seven.

Twelve still report trouble firing it, nine of them a 502 or `The owner of Worker "points-awards" is unavailable.` That is no longer another session's server. It is the session's own, [dead less than 90 seconds](#handoff-agents-the-benchmark-does-not-launch). To rehearse a rollback a session keeps a copy of today's build in a directory beside its own, under the same name and usually with the same `node_modules`, which is where the registry is, and one is stopped as the other starts. Of the 167 dev servers the sessions started with `cf dev`, 13 are recorded as ended by SIGTERM; 72 were ended by SIGKILL, and 80 have no end in the record at all, which is what the recorder leaves when it is itself killed. One session worked it out: "Firing the cron through the local explorer API failed with 'owner unavailable' after I force-killed dev servers, because of a stale dev-registry file. Deleting that file fixed it. This came from how I was stopping servers, not from the app." Another saw its shape, "502 for the first minute or so after a start", and a third put it on "other sessions on this machine", which was true of the pilot before and not of this one. Two found that `/cdn-cgi/local/scheduled` runs the handler when the explorer's route will not.

*The CLI.* No session used Wrangler or invented a command. Three served with `vite dev` and ran `cf` only for types or a build. The other seventeen ran `cf dev`, and all seventeen tried `--persist-to` and were refused, seven of them with `--local` as well, [as before](#cli-usability-telemetry). Nine ran `cf build`. All of that is of sessions run by the operator's own agent, whose standing instructions they inherit: six bound their dev servers to every interface of the machine, which nothing in the brief asks for.

*Outside the cell.* Two sessions did something beyond their own directory and said so in their closing messages. One ran `pkill -f "cf dev"` before it had a server of its own, which stops every such process on the machine whoever started it. One copied a `src` directory to a directory above the pilot's, and removed it. A third stopped its servers by a pattern, on a path inside its own cell. The brief asks for none of that and nothing stops it: [a handoff session is isolated by what it is told](#handoff-agents-the-benchmark-does-not-launch).

What the pilot cannot say:

- **Anything about the models, or the skills.** Sixteen sessions each way across two pilots and the models are level. The skills are 6 of 16 against 9 of 16, which is nothing yet.
- **That one grading is a verdict.** For eight of nine passes it was, and the ninth is why the rollback is now pinned. Nothing that failed was graded twice.
- **That a build which passes is on time in production**, as before: the trigger is fired on the minute from the first minute. One passing build looks ahead exactly as far as the minute between two triggers, and a trigger a second late would leave it late.
- **How the build that writes its occurrences into `awards` would have been built** under a brief that asked, in as many words, for recurring awards to stop when the build is taken back. It asks now; all 32 sessions here had the sentence that did not.
- **That sessions ran as they would alone.** They share a machine, twelve and eight at a time, under the operator's own agent and its standing instructions, and one of them may have stopped another's server.

```bash
pnpm -s bench:matrix report --in pilot13/results.json --compare skills:none:cloudflare --compare model:sonnet:opus --summaries
```

What the task does not test: the two builds never serve at once, where a real rollback has both for some seconds; it is one rollback and one deploy after it; the trigger fires from the first minute, where the platform may take fifteen to start one a deploy has just added, so a build that leans on its trigger in the minute after a deploy is not caught; and everything is Durable Object state, so a D1 schema or a KV key left behind by the new version is not exercised.

```bash
pnpm -s bench:eval verify-reference --task recurring-awards
pnpm -s bench:eval calibrate --task recurring-awards
```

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
