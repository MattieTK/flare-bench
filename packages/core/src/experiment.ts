/**
 * Experiment model for Direction 1 agent evaluations.
 *
 * A benchmark run is a matrix over four axes — task x harness x model x skills —
 * repeated for N trials. Each point is an `ExperimentCell`: one agent session in
 * one fresh container, graded by one task grader. Everything downstream (the
 * runner, storage, reports) is keyed by the cell so that variants can be paired
 * and compared (e.g. "skills on vs off, holding task/harness/model fixed").
 */

export type ModelVendor = "anthropic" | "openai" | "google" | "other";

/** USD per million tokens. `null` means the vendor does not publish that rate. */
export interface ModelTokenPricing {
  inputPerMTok: number;
  outputPerMTok: number;
  cacheReadPerMTok: number | null;
  cacheWritePerMTok: number | null;
}

export interface ModelSpec {
  /** Canonical API model id, passed verbatim to the harness. */
  id: string;
  vendor: ModelVendor;
  label: string;
  /** Short names accepted on the CLI (`--models opus,sonnet`). */
  aliases: string[];
  /**
   * Token pricing used only as a fallback when the harness does not report
   * session cost itself. Absent for models whose rates are not verified.
   */
  pricing?: ModelTokenPricing;
  pricingAsOf?: string;
  pricingSource?: string;
}

const ANTHROPIC_PRICING_SOURCE =
  "Anthropic first-party API rates (claude-api skill model table)";
const ANTHROPIC_PRICING_AS_OF = "2026-11-03";

/**
 * Models with verified ids. Unknown ids are still accepted — see `resolveModel` —
 * so adding a new vendor model never requires a code change, only loses the
 * token-price fallback.
 */
export const MODEL_SPECS: ModelSpec[] = [
  {
    id: "claude-opus-5-5",
    vendor: "anthropic",
    label: "Claude Opus 5.5",
    aliases: ["opus", "opus-5.5"],
    pricing: {
      inputPerMTok: 4,
      outputPerMTok: 20,
      cacheReadPerMTok: 0.2,
      // 5-minute cache writes bill at 1.25x the input rate.
      cacheWritePerMTok: 5,
    },
    pricingAsOf: ANTHROPIC_PRICING_AS_OF,
    pricingSource: ANTHROPIC_PRICING_SOURCE,
  },
  {
    id: "claude-sonnet-5-5",
    vendor: "anthropic",
    label: "Claude Sonnet 5.5",
    aliases: ["sonnet", "sonnet-5.5"],
    pricing: {
      inputPerMTok: 2,
      outputPerMTok: 10,
      cacheReadPerMTok: 0.1,
      cacheWritePerMTok: 2.5,
    },
    pricingAsOf: ANTHROPIC_PRICING_AS_OF,
    pricingSource: ANTHROPIC_PRICING_SOURCE,
  },
  {
    id: "claude-haiku-5-5",
    vendor: "anthropic",
    label: "Claude Haiku 5.5",
    aliases: ["haiku", "haiku-5.5"],
    pricing: {
      // Rates for prompts up to 100K tokens; longer prompts bill higher.
      inputPerMTok: 0.1,
      outputPerMTok: 0.5,
      cacheReadPerMTok: null,
      cacheWritePerMTok: 0.125,
    },
    pricingAsOf: ANTHROPIC_PRICING_AS_OF,
    pricingSource: ANTHROPIC_PRICING_SOURCE,
  },
  {
    id: "claude-fable-5-2",
    vendor: "anthropic",
    label: "Claude Fable 5.2",
    aliases: ["fable", "fable-5.2"],
    pricing: {
      inputPerMTok: 8,
      outputPerMTok: 40,
      cacheReadPerMTok: 0.2,
      cacheWritePerMTok: 10,
    },
    pricingAsOf: ANTHROPIC_PRICING_AS_OF,
    pricingSource: ANTHROPIC_PRICING_SOURCE,
  },
];

function inferVendor(modelId: string): ModelVendor {
  const id = modelId.toLowerCase();
  if (id.startsWith("claude")) return "anthropic";
  if (/^(gpt|o\d|codex)/.test(id)) return "openai";
  if (id.startsWith("gemini")) return "google";
  return "other";
}

/**
 * Resolves a CLI model name to a spec. Known ids/aliases return the registry
 * entry; anything else is passed through with the vendor inferred from its
 * prefix and no pricing.
 */
export function resolveModel(idOrAlias: string): ModelSpec {
  const needle = idOrAlias.trim();
  const lower = needle.toLowerCase();
  const known = MODEL_SPECS.find(
    (m) => m.id === lower || m.aliases.includes(lower),
  );
  if (known) return known;
  return {
    id: needle,
    vendor: inferVendor(needle),
    label: needle,
    aliases: [],
  };
}

export type HarnessId =
  | "reference"
  | "handoff"
  | "claude-code"
  | "codex"
  | "gemini-cli"
  | "antigravity"
  | "opencode"
  | "api-loop";

export type HarnessKind = "reference" | "handoff" | "cli" | "api-loop";

export interface HarnessSpec {
  id: HarnessId;
  name: string;
  kind: HarnessKind;
  /** Model vendors this harness can drive. */
  vendors: ModelVendor[] | "any";
  /**
   * How a skills bundle reaches the agent:
   * - native: the harness has a first-class skills/plugin mechanism
   * - context-file: skills are flattened into the harness's instruction file
   * - none: the harness cannot take skills (only the `none` variant is valid)
   */
  skillsDelivery: "native" | "context-file" | "none";
  /** Where session telemetry (tokens, turns, tool calls) comes from. */
  telemetry: "transcript" | "self-reported" | "none";
  status: "ready" | "experimental" | "planned";
  description: string;
}

export const HARNESS_SPECS: HarnessSpec[] = [
  {
    id: "reference",
    name: "Reference implementation",
    kind: "reference",
    vendors: "any",
    skillsDelivery: "none",
    telemetry: "none",
    status: "ready",
    description:
      "No agent: grades the task's calibrated reference solution. Used to verify graders and set the efficiency baseline.",
  },
  {
    id: "handoff",
    name: "Workspace handoff",
    kind: "handoff",
    vendors: "any",
    skillsDelivery: "context-file",
    telemetry: "self-reported",
    status: "ready",
    description:
      "Stages a workspace and brief, waits for an out-of-band agent (e.g. an orchestrator-spawned subagent) to finish, then grades. Telemetry is whatever the driver reports.",
  },
  {
    id: "claude-code",
    name: "Claude Code",
    kind: "cli",
    vendors: ["anthropic"],
    skillsDelivery: "native",
    telemetry: "transcript",
    status: "experimental",
    description: "Anthropic's Claude Code CLI in headless mode.",
  },
  {
    id: "codex",
    name: "Codex CLI",
    kind: "cli",
    vendors: ["openai"],
    skillsDelivery: "native",
    telemetry: "transcript",
    status: "experimental",
    description: "OpenAI's Codex CLI in non-interactive exec mode.",
  },
  {
    id: "gemini-cli",
    name: "Gemini CLI",
    kind: "cli",
    vendors: ["google"],
    skillsDelivery: "context-file",
    telemetry: "transcript",
    status: "planned",
    description: "Google's Gemini CLI in non-interactive mode.",
  },
  {
    id: "antigravity",
    name: "Antigravity",
    kind: "cli",
    vendors: ["google", "anthropic"],
    skillsDelivery: "context-file",
    telemetry: "transcript",
    status: "planned",
    description: "Google's Antigravity agent.",
  },
  {
    id: "opencode",
    name: "OpenCode",
    kind: "cli",
    vendors: "any",
    skillsDelivery: "context-file",
    telemetry: "transcript",
    status: "planned",
    description: "Provider-agnostic open-source coding agent CLI.",
  },
  {
    id: "api-loop",
    name: "Raw API tool loop",
    kind: "api-loop",
    vendors: "any",
    skillsDelivery: "context-file",
    telemetry: "transcript",
    status: "ready",
    description:
      "flare-bench's own minimal five-tool loop over the provider's chat API. A harness-free control that isolates the model.",
  },
];

export function getHarnessSpec(id: string): HarnessSpec | undefined {
  return HARNESS_SPECS.find((h) => h.id === id);
}

/**
 * A skills variant is the set of guidance bundles installed for the agent.
 * Bundle ids are resolved to concrete sources (pinned git refs, local dirs) by
 * the eval harness, not here — core only names them.
 */
export interface SkillsVariant {
  id: string;
  label: string;
  description: string;
  bundles: string[];
}

export const SKILLS_VARIANTS: SkillsVariant[] = [
  {
    id: "none",
    label: "No skills",
    description:
      "Clean agent: no Cloudflare skills, plugin, MCP server, or extra instruction files. The agent may still discover documentation through the CLI on its own.",
    bundles: [],
  },
  {
    id: "cloudflare",
    label: "Cloudflare skills",
    description:
      "Cloudflare's official agent skills installed through the harness's native mechanism (the Cloudflare plugin for Claude Code).",
    bundles: ["cloudflare-skills"],
  },
];

export function getSkillsVariant(id: string): SkillsVariant | undefined {
  return SKILLS_VARIANTS.find((s) => s.id === id);
}

/** Limits applied to one agent session. Exceeding any ends the session. */
export interface AgentBudget {
  maxWallMs: number;
  maxTurns?: number;
  maxCostUsd?: number;
}

export const DEFAULT_AGENT_BUDGET: AgentBudget = {
  maxWallMs: 30 * 60 * 1000,
};

export interface CellAxes {
  taskId: string;
  harness: HarnessId;
  model: string;
  skills: string;
}

export interface ExperimentMatrix {
  id: string;
  description?: string;
  tasks: string[];
  harnesses: HarnessId[];
  /** Model ids or aliases; resolved through `resolveModel`. */
  models: string[];
  skills: string[];
  trials: number;
  budget?: AgentBudget;
  /** Any cell matching every field of an entry is dropped. */
  exclude?: Partial<CellAxes>[];
  /** Seeds the within-block shuffle of variant order. */
  seed?: number;
}

export interface ExperimentCell extends CellAxes {
  /** Stable, filesystem-safe identity of the cell within its matrix. */
  id: string;
  matrixId: string;
  /** 1-based trial index. */
  trial: number;
  budget: AgentBudget;
}

export interface SkippedCombination {
  harness: HarnessId;
  model: string;
  skills: string;
  reason: string;
}

export interface ExpandedMatrix {
  cells: ExperimentCell[];
  skipped: SkippedCombination[];
}

function slug(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9.-]+/g, "-");
}

/** `variant` identifies the non-task axes: what is being compared across tasks. */
export function variantKey(axes: Omit<CellAxes, "taskId">): string {
  return `${axes.harness}~${slug(axes.model)}~${axes.skills}`;
}

export function cellId(axes: CellAxes, trial: number): string {
  return `${slug(axes.taskId)}~${variantKey(axes)}~t${trial}`;
}

/** Small deterministic PRNG (mulberry32) so cell order and bootstraps are reproducible. */
export function seededRandom(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function shuffleInPlace<T>(items: T[], rand: () => number): T[] {
  for (let i = items.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [items[i], items[j]] = [items[j], items[i]];
  }
  return items;
}

function incompatibility(
  harness: HarnessSpec,
  model: ModelSpec,
  skills: SkillsVariant,
): string | null {
  if (harness.kind === "reference") {
    return skills.bundles.length > 0
      ? "the reference harness runs no agent, so skills do not apply"
      : null;
  }
  if (harness.vendors !== "any" && !harness.vendors.includes(model.vendor)) {
    return `${harness.name} cannot drive ${model.vendor} models`;
  }
  if (skills.bundles.length > 0 && harness.skillsDelivery === "none") {
    return `${harness.name} has no way to receive skills`;
  }
  return null;
}

/**
 * Expands a matrix into runnable cells.
 *
 * Ordering is trial-major, then task, with the variants inside each
 * (trial, task) block shuffled by the matrix seed. A run that is stopped early
 * therefore has near-equal trials for every variant, and no variant
 * systematically runs first (warm caches, rate limits, time of day).
 */
export function expandMatrix(matrix: ExperimentMatrix): ExpandedMatrix {
  const trials = Math.max(1, Math.floor(matrix.trials));
  const budget = matrix.budget ?? DEFAULT_AGENT_BUDGET;
  const skipped: SkippedCombination[] = [];
  const variants: Omit<CellAxes, "taskId">[] = [];

  for (const harnessId of matrix.harnesses) {
    const harness = getHarnessSpec(harnessId);
    if (!harness) throw new Error(`Unknown harness: ${harnessId}`);
    for (const modelName of matrix.models) {
      const model = resolveModel(modelName);
      for (const skillsId of matrix.skills) {
        const skills = getSkillsVariant(skillsId);
        if (!skills) throw new Error(`Unknown skills variant: ${skillsId}`);
        const reason = incompatibility(harness, model, skills);
        if (reason) {
          skipped.push({
            harness: harness.id,
            model: model.id,
            skills: skills.id,
            reason,
          });
          continue;
        }
        variants.push({
          harness: harness.id,
          model: model.id,
          skills: skills.id,
        });
      }
    }
  }

  const isExcluded = (axes: CellAxes) =>
    (matrix.exclude ?? []).some((rule) =>
      (Object.keys(rule) as (keyof CellAxes)[]).every((k) => {
        const want = rule[k];
        if (want === undefined) return true;
        return k === "model"
          ? resolveModel(want).id === axes.model
          : want === axes[k];
      }),
    );

  const rand = seededRandom(matrix.seed ?? 1);
  const cells: ExperimentCell[] = [];
  for (let trial = 1; trial <= trials; trial++) {
    for (const taskId of matrix.tasks) {
      const block = shuffleInPlace([...variants], rand);
      for (const variant of block) {
        const axes: CellAxes = { taskId, ...variant };
        if (isExcluded(axes)) continue;
        cells.push({
          ...axes,
          id: cellId(axes, trial),
          matrixId: matrix.id,
          trial,
          budget,
        });
      }
    }
  }

  return { cells, skipped };
}

export interface TokenUsage {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

export type AgentExit =
  | "completed"
  | "timeout"
  | "budget-exceeded"
  | "error"
  | "refused";

/** Normalized record of one agent session, whatever harness produced it. */
export interface AgentTelemetry {
  exit: AgentExit;
  wallMs: number;
  /** Assistant turns (model responses), not tool calls. */
  turns: number;
  toolCalls: number;
  toolCallsByName: Record<string, number>;
  tokens: TokenUsage | null;
  costUsd: number | null;
  /** `harness` = reported by the harness; `token-estimate` = tokens x list price. */
  costSource: "harness" | "token-estimate" | "none";
  /** Skills the transcript shows the agent actually loaded. */
  skillsInvoked: string[];
  harnessVersion?: string;
  errorMessage?: string;
  /**
   * `transcript` = parsed from the harness's own event stream;
   * `self-reported` = stated by whoever drove a handoff session. Self-reported
   * numbers are not comparable with transcript ones and are labelled as such.
   */
  source?: "transcript" | "self-reported";
  /** Token total when the driver could not split it by class (handoff). Not priced. */
  reportedTotalTokens?: number;
  /**
   * What the session said when it handed the work back: what it built, why,
   * and what it did not check. It is the session's account and nothing is
   * graded from it. It is kept because it is the only record of a reason:
   * the source shows that a build has no background move, and only this
   * says the session left it out to keep a timer off the bill.
   */
  summary?: string;
}

/**
 * What the driver of a handoff session reports when it hands the workspace
 * back. Everything but the wall time is optional: a driver states what it
 * actually knows and nothing is inferred from what it leaves out.
 */
export interface HandoffReport {
  wallMs: number;
  exit?: AgentExit;
  turns?: number;
  toolCalls?: number;
  tokens?: TokenUsage;
  totalTokens?: number;
  costUsd?: number;
  skillsInvoked?: string[];
  /** The driver's identity for the record, e.g. "Claude Code subagent (sonnet)". */
  driver?: string;
  notes?: string;
  /** The session's closing message, verbatim. */
  summary?: string;
}

/** Normalizes a handoff driver's report into session telemetry. */
export function telemetryFromHandoff(
  report: HandoffReport,
  pricing?: ModelTokenPricing,
): AgentTelemetry {
  const estimate = report.tokens ? estimateAgentCostUsd(report.tokens, pricing) : null;
  const costUsd = report.costUsd ?? estimate;
  return {
    exit: report.exit ?? "completed",
    wallMs: Math.max(0, report.wallMs),
    turns: report.turns ?? 0,
    toolCalls: report.toolCalls ?? 0,
    toolCallsByName: {},
    tokens: report.tokens ?? null,
    costUsd,
    costSource:
      report.costUsd !== undefined ? "harness" : estimate !== null ? "token-estimate" : "none",
    skillsInvoked: report.skillsInvoked ?? [],
    harnessVersion: report.driver,
    source: "self-reported",
    ...(report.totalTokens !== undefined && !report.tokens
      ? { reportedTotalTokens: report.totalTokens }
      : {}),
    ...(report.summary?.trim() ? { summary: report.summary.trim() } : {}),
  };
}

export function emptyTokenUsage(): TokenUsage {
  return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
}

export function totalTokens(usage: TokenUsage): number {
  return usage.input + usage.output + usage.cacheRead + usage.cacheWrite;
}

/**
 * Prices a session from its token counts. Returns null when the model has no
 * verified pricing, or when the session used a token class the vendor does not
 * publish a rate for — an unknown rate is not treated as free.
 */
export function estimateAgentCostUsd(
  usage: TokenUsage,
  pricing: ModelTokenPricing | undefined,
): number | null {
  if (!pricing) return null;
  if (usage.cacheRead > 0 && pricing.cacheReadPerMTok === null) return null;
  if (usage.cacheWrite > 0 && pricing.cacheWritePerMTok === null) return null;
  const usd =
    (usage.input * pricing.inputPerMTok +
      usage.output * pricing.outputPerMTok +
      usage.cacheRead * (pricing.cacheReadPerMTok ?? 0) +
      usage.cacheWrite * (pricing.cacheWritePerMTok ?? 0)) /
    1_000_000;
  return Math.round(usd * 1_000_000) / 1_000_000;
}
