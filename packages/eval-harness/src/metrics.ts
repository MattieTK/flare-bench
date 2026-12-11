import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { gzipSync } from "node:zlib";
import type { LatencyHistogram } from "@flare-bench/core";
import { hostSandboxEnv } from "./sandbox.ts";

export function resolveCfBin(startDir = process.cwd()): string {
  let cur = resolve(startDir);
  while (true) {
    const candidate = join(cur, "node_modules", ".bin", "cf");
    if (existsSync(candidate)) {
      return candidate;
    }
    const parent = dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return "cf";
}

export function computeLatencyHistogram(
  samplesMs: number[],
  errors: number,
  totalDurationMs: number,
): LatencyHistogram {
  const count = samplesMs.length + errors;
  if (samplesMs.length === 0) {
    return {
      count,
      errors,
      p50Ms: 0,
      p90Ms: 0,
      p95Ms: 0,
      p99Ms: 0,
      maxMs: 0,
      meanMs: 0,
      rps: 0,
    };
  }
  const sorted = [...samplesMs].sort((a, b) => a - b);
  const pick = (p: number) => {
    const idx = Math.min(
      sorted.length - 1,
      Math.max(0, Math.ceil((p / 100) * sorted.length) - 1),
    );
    return Math.round(sorted[idx] * 100) / 100;
  };
  const sum = sorted.reduce((a, b) => a + b, 0);
  const durSec = Math.max(0.001, totalDurationMs / 1000);
  return {
    count,
    errors,
    p50Ms: pick(50),
    p90Ms: pick(90),
    p95Ms: pick(95),
    p99Ms: pick(99),
    maxMs: Math.round(sorted[sorted.length - 1] * 100) / 100,
    meanMs: Math.round((sum / sorted.length) * 100) / 100,
    rps: Math.round((samplesMs.length / durSec) * 10) / 10,
  };
}

export interface BuildOutputMetrics {
  valid: boolean;
  bundleRawBytes: number;
  bundleGzipBytes: number;
  assetBytes: number;
  configJson?: Record<string, unknown>;
}

export function analyzeBuildOutput(projectDir: string): BuildOutputMetrics {
  const outRoot = join(projectDir, ".cloudflare", "output", "v1");
  const cfgPath = join(outRoot, "config.json");
  if (!existsSync(cfgPath)) {
    return { valid: false, bundleRawBytes: 0, bundleGzipBytes: 0, assetBytes: 0 };
  }

  let configJson: Record<string, unknown> | undefined;
  try {
    configJson = JSON.parse(readFileSync(cfgPath, "utf8")) as Record<
      string,
      unknown
    >;
  } catch {
    return { valid: false, bundleRawBytes: 0, bundleGzipBytes: 0, assetBytes: 0 };
  }

  let bundleRawBytes = 0;
  let bundleGzipBytes = 0;
  let assetBytes = 0;

  const walk = (dir: string, inAssets: boolean) => {
    if (!existsSync(dir)) return;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full, inAssets || entry.name === "assets");
      } else if (entry.isFile()) {
        if (entry.name === "config.json" && dir === outRoot) continue;
        const size = statSync(full).size;
        if (
          !inAssets &&
          (entry.name.endsWith(".js") ||
            entry.name.endsWith(".mjs") ||
            entry.name.endsWith(".wasm"))
        ) {
          bundleRawBytes += size;
          const content = readFileSync(full);
          bundleGzipBytes += gzipSync(content).byteLength;
        } else if (inAssets) {
          assetBytes += size;
        }
      }
    }
  };

  walk(outRoot, false);
  return {
    valid: true,
    bundleRawBytes,
    bundleGzipBytes,
    assetBytes,
    configJson,
  };
}

export interface WorkersCheckMetrics {
  passed: boolean;
  startupCpuMs: number;
  startupWallMs: number;
  rawJson?: unknown;
  detail: string;
}

export function runWorkersCheck(
  projectDir: string,
  cfBin = resolveCfBin(projectDir),
  env: Record<string, string> = hostSandboxEnv(),
): WorkersCheckMetrics {
  const profilePath = join(projectDir, ".cloudflare", "eval-startup.cpuprofile");
  mkdirSync(dirname(profilePath), { recursive: true });

  const proc = spawnSync(
    cfBin,
    ["workers", "check", "--prebuilt", "--outfile", profilePath],
    {
      cwd: projectDir,
      encoding: "utf8",
      env,
      timeout: 60_000,
    },
  );

  const stdout = (proc.stdout ?? "").trim();
  const stderr = (proc.stderr ?? "").trim();
  let parsed: Record<string, unknown> | null = null;
  try {
    const jsonStart = stdout.indexOf("{");
    if (jsonStart >= 0) {
      parsed = JSON.parse(stdout.slice(jsonStart)) as Record<string, unknown>;
    }
  } catch {
    parsed = null;
  }

  const startupObj =
    parsed && typeof parsed.startup === "object" && parsed.startup
      ? (parsed.startup as Record<string, unknown>)
      : null;

  const startupCpuMs =
    (typeof startupObj?.activeTimeMs === "number"
      ? Math.round(startupObj.activeTimeMs * 100) / 100
      : 0) ||
    extractNumericMetric(parsed, [
      "activeTimeMs",
      "sampledTimeMs",
      "cpuTimeMs",
      "startupCpuMs",
      "startupTimeMs",
      "cpuMs",
      "startup_ms",
    ]);
  const startupWallMs =
    (typeof startupObj?.profileWindowMs === "number"
      ? Math.round(startupObj.profileWindowMs * 100) / 100
      : 0) ||
    extractNumericMetric(parsed, [
      "profileWindowMs",
      "sampledTimeMs",
      "wallTimeMs",
      "startupWallMs",
      "durationMs",
    ]);

  return {
    passed: proc.status === 0,
    startupCpuMs: startupCpuMs || startupWallMs || 0,
    startupWallMs: startupWallMs || startupCpuMs || 0,
    rawJson: parsed ?? undefined,
    detail: proc.status === 0 ? "ok" : stderr || stdout || `exit ${proc.status}`,
  };
}

function extractNumericMetric(
  obj: unknown,
  candidateKeys: string[],
): number {
  if (!obj || typeof obj !== "object") return 0;
  for (const [k, v] of Object.entries(obj as Record<string, unknown>)) {
    if (typeof v === "number" && Number.isFinite(v) && candidateKeys.includes(k)) {
      return Math.round(v * 100) / 100;
    }
    if (v && typeof v === "object") {
      const nested = extractNumericMetric(v, candidateKeys);
      if (nested > 0) return nested;
    }
  }
  return 0;
}

export interface MiniflareStateMetrics {
  d1DbBytes: number;
  d1Tables: number;
  d1Indexes: number;
  doSqliteDbBytes: number;
  doSqliteRows: number;
  r2StoredBytes: number;
  r2ObjectCount: number;
  kvKeyCount: number;
}

export async function inspectMiniflareState(
  persistDir: string,
): Promise<MiniflareStateMetrics> {
  const result: MiniflareStateMetrics = {
    d1DbBytes: 0,
    d1Tables: 0,
    d1Indexes: 0,
    doSqliteDbBytes: 0,
    doSqliteRows: 0,
    r2StoredBytes: 0,
    r2ObjectCount: 0,
    kvKeyCount: 0,
  };
  const v3Dir = join(persistDir, "v3");
  if (!existsSync(v3Dir)) return result;

  type SqliteDb = {
    prepare: (sql: string) => { all: () => unknown[]; get: () => unknown };
    close: () => void;
  };
  type SqliteCtor = new (
    path: string,
    opts?: { readOnly?: boolean },
  ) => SqliteDb;

  let loadedCtor: SqliteCtor | null = null;
  try {
    const sqliteMod = (await import("node:sqlite")) as unknown as {
      DatabaseSync?: SqliteCtor;
    };
    loadedCtor = sqliteMod.DatabaseSync ?? null;
  } catch {
    loadedCtor = null;
  }

  const ctor = loadedCtor;
  const inspectSqlite = (filePath: string) => {
    if (!ctor) return { tables: 0, indexes: 0, rows: 0 };
    let db: SqliteDb | null = null;
    try {
      const opened = new ctor(filePath, { readOnly: true });
      db = opened;
      const objects = opened
        .prepare(
          `SELECT type, name FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%'`,
        )
        .all() as Array<{ type: string; name: string }>;
      let tables = 0;
      let indexes = 0;
      let rows = 0;
      for (const obj of objects) {
        if (obj.type === "table") {
          tables += 1;
          try {
            const cnt = opened
              .prepare(`SELECT COUNT(*) as c FROM "${obj.name.replace(/"/g, '""')}"`)
              .get() as { c?: number } | undefined;
            rows += Number(cnt?.c ?? 0);
          } catch {
            // FTS shadow or virtual tables can fail direct count in rare cases
          }
        } else if (obj.type === "index") {
          indexes += 1;
        }
      }
      return { tables, indexes, rows };
    } catch {
      return { tables: 0, indexes: 0, rows: 0 };
    } finally {
      try {
        db?.close();
      } catch {
        // ignore
      }
    }
  };

  const walk = (dir: string, section: "d1" | "do" | "r2" | "kv" | "other") => {
    if (!existsSync(dir)) return;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        let nextSection = section;
        if (dir === v3Dir) {
          if (entry.name.includes("d1")) nextSection = "d1";
          else if (entry.name.includes("do")) nextSection = "do";
          else if (entry.name.includes("r2")) nextSection = "r2";
          else if (entry.name.includes("kv")) nextSection = "kv";
        }
        walk(full, nextSection);
      } else if (entry.isFile()) {
        const size = statSync(full).size;
        if (
          section === "d1" &&
          (entry.name.endsWith(".sqlite") || entry.name.endsWith(".db"))
        ) {
          result.d1DbBytes += size;
          const stats = inspectSqlite(full);
          result.d1Tables += stats.tables;
          result.d1Indexes += stats.indexes;
        } else if (
          section === "do" &&
          (entry.name.endsWith(".sqlite") || entry.name.endsWith(".db"))
        ) {
          result.doSqliteDbBytes += size;
          const stats = inspectSqlite(full);
          result.doSqliteRows += stats.rows;
        } else if (section === "r2" && !entry.name.endsWith(".sqlite")) {
          if (full.includes("blobs")) {
            result.r2StoredBytes += size;
            result.r2ObjectCount += 1;
          }
        } else if (section === "kv" && !entry.name.endsWith(".sqlite")) {
          if (full.includes("blobs")) {
            result.kvKeyCount += 1;
          }
        }
      }
    }
  };

  walk(v3Dir, "other");
  return result;
}

/**
 * Samples cumulative CPU milliseconds consumed by a process group (works on macOS and Linux).
 */
export function readProcessGroupCpuMs(pgid: number): number {
  const proc = spawnSync("ps", ["-eo", "pgid=,cputime="], {
    encoding: "utf8",
    timeout: 3000,
  });
  if (proc.status !== 0 || !proc.stdout) return 0;

  let totalMs = 0;
  for (const line of proc.stdout.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const parts = trimmed.split(/\s+/);
    if (parts.length < 2) continue;
    const rowPgid = Number(parts[0]);
    if (rowPgid !== pgid) continue;
    totalMs += parseCpuTimeString(parts[1]);
  }
  return totalMs;
}

function parseCpuTimeString(str: string): number {
  // Formats: MM:SS.ss or HH:MM:SS or DD-HH:MM:SS
  let days = 0;
  let rest = str;
  if (rest.includes("-")) {
    const [d, r] = rest.split("-");
    days = Number(d) || 0;
    rest = r;
  }
  const segs = rest.split(":").map(Number);
  if (segs.some((n) => !Number.isFinite(n))) return 0;
  if (segs.length === 2) {
    return (days * 86400 + segs[0] * 60 + segs[1]) * 1000;
  }
  if (segs.length === 3) {
    return (days * 86400 + segs[0] * 3600 + segs[1] * 60 + segs[2]) * 1000;
  }
  return 0;
}
