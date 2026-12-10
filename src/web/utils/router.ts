import type { MigrationStageName } from "@flare-bench/core";

export type AppRoute =
  | { page: "overview"; hash: string }
  | { page: "evals"; runId?: string; sort?: string; hash: string }
  | { page: "eval-task"; taskId: string; runId?: string; hash: string }
  | {
      page: "migrations";
      runId?: string;
      base?: string;
      tier?: string;
      sort?: string;
      hash: string;
    }
  | {
      page: "migration-framework";
      frameworkId: string;
      runId?: string;
      hash: string;
    }
  | { page: "launch"; runId?: string; hash: string };

export const MIGRATION_STAGES: readonly MigrationStageName[] = [
  "generate",
  "migrate",
  "audit",
  "build",
  "deploy_dry_run",
  "workers_check",
  "smoke_test",
];

const MIGRATION_STAGE_SET = new Set<string>(MIGRATION_STAGES);

export function isMigrationStageName(value: string): value is MigrationStageName {
  return MIGRATION_STAGE_SET.has(value);
}

export function normalizeHash(raw: string): string {
  return raw.trim().replace(/^#+/, "");
}

function safeDecode(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

export function parseAppUrl(
  pathname: string,
  search = "",
  hash = "",
): AppRoute {
  const cleanHash = normalizeHash(hash);
  const query = search.startsWith("?") ? search.slice(1) : search;
  const params = new URLSearchParams(query);
  const runId = params.get("run")?.trim() || undefined;
  const trimmedPath = pathname.length > 1 ? pathname.replace(/\/+$/, "") : pathname;
  const parts = trimmedPath
    .split("/")
    .filter(Boolean)
    .map(safeDecode);

  if (parts.length === 0) {
    return { page: "overview", hash: cleanHash };
  }

  if (parts[0] === "evals") {
    if (parts.length === 1) {
      const sort = params.get("sort")?.trim() || undefined;
      return {
        page: "evals",
        ...(runId ? { runId } : {}),
        ...(sort ? { sort } : {}),
        hash: cleanHash,
      };
    }
    if (parts[1] === "tasks" && parts[2] && parts.length === 3) {
      return {
        page: "eval-task",
        taskId: parts[2],
        ...(runId ? { runId } : {}),
        hash: cleanHash,
      };
    }
  }

  if (parts[0] === "migrations") {
    if (parts.length === 1) {
      const base = params.get("base")?.trim() || undefined;
      const tier = params.get("tier")?.trim() || undefined;
      const sort = params.get("sort")?.trim() || undefined;
      return {
        page: "migrations",
        ...(runId ? { runId } : {}),
        ...(base ? { base } : {}),
        ...(tier ? { tier } : {}),
        ...(sort ? { sort } : {}),
        hash: cleanHash,
      };
    }
    if (parts[1] === "runs" && parts[2] && parts[3] && parts.length === 4) {
      return {
        page: "migration-framework",
        frameworkId: parts[3],
        runId: parts[2],
        hash: cleanHash,
      };
    }
    if (parts.length === 2) {
      return {
        page: "migration-framework",
        frameworkId: parts[1],
        ...(runId ? { runId } : {}),
        hash: cleanHash,
      };
    }
  }

  if (parts[0] === "launch" && parts.length === 1) {
    return {
      page: "launch",
      ...(runId ? { runId } : {}),
      hash: cleanHash,
    };
  }

  return { page: "overview", hash: cleanHash };
}

export function buildAppUrl(route: AppRoute): string {
  const params = new URLSearchParams();
  let pathname = "/";

  switch (route.page) {
    case "overview":
      pathname = "/";
      break;
    case "evals":
      pathname = "/evals";
      if (route.runId) params.set("run", route.runId);
      if (route.sort) params.set("sort", route.sort);
      break;
    case "eval-task":
      pathname = `/evals/tasks/${encodeURIComponent(route.taskId)}`;
      if (route.runId) params.set("run", route.runId);
      break;
    case "migrations":
      pathname = "/migrations";
      if (route.runId) params.set("run", route.runId);
      if (route.base) params.set("base", route.base);
      if (route.tier) params.set("tier", route.tier);
      if (route.sort) params.set("sort", route.sort);
      break;
    case "migration-framework":
      pathname = `/migrations/${encodeURIComponent(route.frameworkId)}`;
      if (route.runId) params.set("run", route.runId);
      break;
    case "launch":
      pathname = "/launch";
      if (route.runId) params.set("run", route.runId);
      break;
  }

  const qs = params.toString();
  const cleanHash = normalizeHash(route.hash);
  return `${pathname}${qs ? `?${qs}` : ""}${cleanHash ? `#${cleanHash}` : ""}`;
}

export type MigrationDetailTab =
  | "terminal"
  | "container"
  | "stages"
  | "audit"
  | "artifacts";

export interface MigrationDetailHashState {
  tab: MigrationDetailTab;
  stageFilter: MigrationStageName | "all";
  attempt?: number;
  openStages: MigrationStageName[];
  hasExplicitStages: boolean;
  artifactTarget?: "canonical" | number;
  scrollTargetId: string | null;
}

export function parseMigrationDetailHash(
  rawHash: string,
): MigrationDetailHashState {
  const h = normalizeHash(rawHash);
  const base: MigrationDetailHashState = {
    tab: "terminal",
    stageFilter: "all",
    openStages: [],
    hasExplicitStages: false,
    scrollTargetId: null,
  };
  if (!h) return base;

  if (h === "terminal") {
    return { ...base, tab: "terminal", scrollTargetId: "detail-tabs" };
  }
  if (h.startsWith("terminal/")) {
    const candidate = h.slice("terminal/".length);
    return {
      ...base,
      tab: "terminal",
      stageFilter: isMigrationStageName(candidate) ? candidate : "all",
      scrollTargetId: "detail-tabs",
    };
  }

  if (h === "container") {
    return { ...base, tab: "container", scrollTargetId: "detail-tabs" };
  }
  if (h.startsWith("container/attempt-")) {
    const n = Number.parseInt(h.slice("container/attempt-".length), 10);
    return {
      ...base,
      tab: "container",
      ...(Number.isFinite(n) && n >= 1 ? { attempt: n } : {}),
      scrollTargetId: "detail-tabs",
    };
  }

  if (h === "stages") {
    return {
      ...base,
      tab: "stages",
      hasExplicitStages: true,
      openStages: [],
      scrollTargetId: "detail-tabs",
    };
  }
  if (h.startsWith("stage/")) {
    const candidate = h.slice("stage/".length);
    if (isMigrationStageName(candidate)) {
      return {
        ...base,
        tab: "stages",
        hasExplicitStages: true,
        openStages: [candidate],
        scrollTargetId: `stage-${candidate}`,
      };
    }
    return {
      ...base,
      tab: "stages",
      hasExplicitStages: true,
      openStages: [],
      scrollTargetId: "detail-tabs",
    };
  }
  if (h.startsWith("stages/")) {
    const seen = new Set<MigrationStageName>();
    for (const part of h.slice("stages/".length).split(",")) {
      const trimmed = part.trim();
      if (isMigrationStageName(trimmed)) {
        seen.add(trimmed);
      }
    }
    const openStages = [...seen];
    return {
      ...base,
      tab: "stages",
      hasExplicitStages: true,
      openStages,
      scrollTargetId: openStages[0] ? `stage-${openStages[0]}` : "detail-tabs",
    };
  }

  if (h === "audit") {
    return { ...base, tab: "audit", scrollTargetId: "detail-tabs" };
  }

  if (h === "artifacts") {
    return { ...base, tab: "artifacts", scrollTargetId: "detail-tabs" };
  }
  if (h === "artifacts/canonical") {
    return {
      ...base,
      tab: "artifacts",
      artifactTarget: "canonical",
      scrollTargetId: "detail-tabs",
    };
  }
  if (h.startsWith("artifacts/attempt-")) {
    const n = Number.parseInt(h.slice("artifacts/attempt-".length), 10);
    return {
      ...base,
      tab: "artifacts",
      ...(Number.isFinite(n) && n >= 1 ? { artifactTarget: n } : {}),
      scrollTargetId: "detail-tabs",
    };
  }

  return base;
}

export function buildMigrationDetailHash(input: {
  tab: MigrationDetailTab;
  stageFilter?: MigrationStageName | "all";
  attempt?: number;
  openStages?: MigrationStageName[];
  artifactTarget?: "canonical" | number;
}): string {
  switch (input.tab) {
    case "terminal":
      return input.stageFilter && input.stageFilter !== "all"
        ? `terminal/${input.stageFilter}`
        : "terminal";
    case "container":
      return input.attempt && input.attempt >= 1
        ? `container/attempt-${input.attempt}`
        : "container";
    case "stages": {
      const unique = [
        ...new Set((input.openStages ?? []).filter(isMigrationStageName)),
      ];
      if (unique.length === 0) return "stages";
      if (unique.length === 1) return `stage/${unique[0]}`;
      return `stages/${unique.join(",")}`;
    }
    case "audit":
      return "audit";
    case "artifacts":
      if (input.artifactTarget === "canonical") return "artifacts/canonical";
      if (
        typeof input.artifactTarget === "number" &&
        input.artifactTarget >= 1
      ) {
        return `artifacts/attempt-${input.artifactTarget}`;
      }
      return "artifacts";
  }
}

export function parseEvalTaskHash(rawHash: string): {
  expandPrompt: boolean;
  sectionId: string | null;
} {
  const h = normalizeHash(rawHash);
  if (h === "prompt") {
    return { expandPrompt: true, sectionId: "prompt" };
  }
  if (
    h === "architecture" ||
    h === "grader" ||
    h === "sla" ||
    h === "telemetry"
  ) {
    return { expandPrompt: false, sectionId: h };
  }
  return { expandPrompt: false, sectionId: null };
}

export function parseEvalsHash(rawHash: string): {
  expandMethodology: boolean;
  telemetryTaskId?: string;
  sectionId: string | null;
} {
  const h = normalizeHash(rawHash);
  if (h === "methodology") {
    return { expandMethodology: true, sectionId: "methodology" };
  }
  if (h === "telemetry") {
    return { expandMethodology: false, sectionId: "telemetry" };
  }
  if (h.startsWith("telemetry/")) {
    const taskId = h.slice("telemetry/".length).trim();
    return {
      expandMethodology: false,
      ...(taskId ? { telemetryTaskId: taskId } : {}),
      sectionId: "telemetry",
    };
  }
  return { expandMethodology: false, sectionId: null };
}

export function getRouteTitle(
  route: AppRoute,
  labels?: { frameworkName?: string; taskName?: string },
): string {
  switch (route.page) {
    case "overview":
      return "flare-bench — Overview";
    case "evals":
      return "Agent Benchmarks — flare-bench";
    case "eval-task":
      return `${labels?.taskName ?? route.taskId} · Agent Benchmarks — flare-bench`;
    case "migrations":
      return "cf Migration Matrix — flare-bench";
    case "migration-framework":
      return `${labels?.frameworkName ?? route.frameworkId} · cf Migration Matrix — flare-bench`;
    case "launch":
      return "Run & Live Logs — flare-bench";
  }
}
