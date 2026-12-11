import { spawnSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
} from "node:fs";
import { join } from "node:path";
import { getSkillsVariant, type ArmExpectation } from "@flare-bench/core";

/**
 * A guidance bundle pinned to an exact commit. The "skills on" arm of an
 * experiment is only reproducible if every cell sees byte-identical guidance,
 * so bundles are never tracked by branch.
 */
export interface SkillBundleSource {
  id: string;
  repo: string;
  /** Full commit SHA. */
  ref: string;
  license: string;
  /** Plugin name the bundle registers under in harnesses with plugins. */
  pluginName: string;
  pluginVersion: string;
  /** Prefix of the bundle's skill names when loaded as a plugin. */
  skillPrefix: string;
  /** Directory inside the checkout that holds one folder per skill. */
  skillsSubdir: string;
  pinnedAt: string;
}

export const SKILL_BUNDLES: Record<string, SkillBundleSource> = {
  "cloudflare-skills": {
    id: "cloudflare-skills",
    repo: "https://github.com/cloudflare/skills.git",
    ref: "a1a43d22585ad23bc4e51dc45dd70be030315939",
    license: "Apache-2.0",
    pluginName: "cloudflare",
    pluginVersion: "1.0.4",
    skillPrefix: "cloudflare:",
    skillsSubdir: "skills",
    pinnedAt: "2026-12-09",
  },
};

export interface ResolvedSkillBundle {
  source: SkillBundleSource;
  dir: string;
  /** Commit the checkout is at, or null when it cannot be determined. */
  ref: string | null;
  /** True when `ref` equals the pinned commit. */
  verified: boolean;
  skillNames: string[];
}

export interface ResolveSkillsOptions {
  /** Where pinned checkouts are cached. */
  cacheDir: string;
  /**
   * Pre-provisioned checkouts by bundle id (e.g. baked into the runner image).
   * Also read from `FLARE_BENCH_SKILLS_DIR_<ID>` with the id upper-snake-cased.
   */
  localDirs?: Record<string, string>;
  /** Refuse to clone; only local or cached checkouts are accepted. */
  offline?: boolean;
}

function git(args: string[], cwd: string): { ok: boolean; out: string } {
  const proc = spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
    timeout: 120_000,
  });
  return {
    ok: proc.status === 0,
    out: `${proc.stdout ?? ""}${proc.stderr ?? ""}`.trim(),
  };
}

/** Marker written into checkouts whose `.git` was stripped (image layers). */
export const SKILLS_REF_MARKER = ".flare-bench-ref";

function checkoutRef(dir: string): string | null {
  const marker = join(dir, SKILLS_REF_MARKER);
  if (existsSync(marker)) return readFileSync(marker, "utf8").trim() || null;
  if (!existsSync(join(dir, ".git"))) return null;
  const head = git(["rev-parse", "HEAD"], dir);
  return head.ok ? head.out : null;
}

function listSkills(dir: string, source: SkillBundleSource): string[] {
  const root = join(dir, source.skillsSubdir);
  if (!existsSync(root)) return [];
  return readdirSync(root, { withFileTypes: true })
    .filter((e) => e.isDirectory() && existsSync(join(root, e.name, "SKILL.md")))
    .map((e) => e.name)
    .sort();
}

function envKeyFor(bundleId: string): string {
  return `FLARE_BENCH_SKILLS_DIR_${bundleId.toUpperCase().replace(/[^A-Z0-9]+/g, "_")}`;
}

/** Returns a local checkout of the bundle at its pinned commit, cloning if needed. */
export function resolveSkillBundle(
  bundleId: string,
  options: ResolveSkillsOptions,
): ResolvedSkillBundle {
  const source = SKILL_BUNDLES[bundleId];
  if (!source) throw new Error(`Unknown skills bundle: ${bundleId}`);

  const describe = (dir: string): ResolvedSkillBundle => {
    const ref = checkoutRef(dir);
    return {
      source,
      dir,
      ref,
      verified: ref === source.ref,
      skillNames: listSkills(dir, source),
    };
  };

  const local = options.localDirs?.[bundleId] ?? process.env[envKeyFor(bundleId)];
  if (local) {
    if (!existsSync(local)) {
      throw new Error(`Skills bundle ${bundleId}: ${local} does not exist`);
    }
    const resolved = describe(local);
    if (resolved.skillNames.length === 0) {
      throw new Error(`Skills bundle ${bundleId}: no skills found in ${local}`);
    }
    return resolved;
  }

  const target = join(options.cacheDir, `${bundleId}@${source.ref.slice(0, 12)}`);
  if (existsSync(target)) {
    const cached = describe(target);
    if (cached.verified && cached.skillNames.length > 0) return cached;
    rmSync(target, { recursive: true, force: true });
  }
  if (options.offline) {
    throw new Error(
      `Skills bundle ${bundleId}@${source.ref.slice(0, 12)} is not cached and offline mode is on`,
    );
  }

  // Fetch exactly the pinned commit. Build in a scratch dir and rename so a
  // failed or concurrent fetch never leaves a half-populated cache entry.
  mkdirSync(options.cacheDir, { recursive: true });
  const scratch = `${target}.tmp-${process.pid}-${Date.now()}`;
  mkdirSync(scratch, { recursive: true });
  try {
    const steps: string[][] = [
      ["init", "--quiet"],
      ["fetch", "--quiet", "--depth", "1", source.repo, source.ref],
      ["-c", "advice.detachedHead=false", "checkout", "--quiet", "FETCH_HEAD"],
    ];
    for (const step of steps) {
      const res = git(step, scratch);
      if (!res.ok) {
        throw new Error(
          `Skills bundle ${bundleId}: git ${step[0]} failed: ${res.out.slice(-600)}`,
        );
      }
    }
    try {
      renameSync(scratch, target);
    } catch (err) {
      // Another process won the race; use its checkout.
      if (!existsSync(target)) throw err;
    }
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }

  const resolved = describe(target);
  if (!resolved.verified) {
    throw new Error(
      `Skills bundle ${bundleId}: checkout is at ${resolved.ref}, expected ${source.ref}`,
    );
  }
  return resolved;
}

/** Resolves every bundle of a skills variant (`none` resolves to an empty list). */
export function resolveSkillsVariant(
  variantId: string,
  options: ResolveSkillsOptions,
): ResolvedSkillBundle[] {
  const variant = getSkillsVariant(variantId);
  if (!variant) throw new Error(`Unknown skills variant: ${variantId}`);
  return variant.bundles.map((id) => resolveSkillBundle(id, options));
}

/**
 * Copies a bundle's skill folders into a harness's skills directory (for
 * harnesses that discover skills from the filesystem rather than a plugin).
 * Only the skills are copied: the bundle's MCP server config is left behind so
 * the arm measures guidance, not a remote tool server.
 */
export function installSkillsDirectory(
  bundle: ResolvedSkillBundle,
  targetDir: string,
): string[] {
  mkdirSync(targetDir, { recursive: true });
  const root = join(bundle.dir, bundle.source.skillsSubdir);
  for (const name of bundle.skillNames) {
    cpSync(join(root, name), join(targetDir, name), { recursive: true });
  }
  return bundle.skillNames;
}

function frontmatterField(text: string, field: string): string | null {
  if (!text.startsWith("---")) return null;
  const end = text.indexOf("\n---", 3);
  if (end < 0) return null;
  const lines = text.slice(3, end).split("\n");
  for (let i = 0; i < lines.length; i++) {
    const m = lines[i].match(new RegExp(`^${field}:\\s*(.*)$`));
    if (!m) continue;
    let value = m[1].trim();
    // Folded or literal block scalars continue on indented lines.
    if (value === "" || value === ">" || value === "|" || value === ">-" || value === "|-") {
      const parts: string[] = [];
      for (let j = i + 1; j < lines.length && /^\s+\S/.test(lines[j]); j++) {
        parts.push(lines[j].trim());
      }
      value = parts.join(" ");
    }
    return value.replace(/^["']|["']$/g, "") || null;
  }
  return null;
}

/**
 * The skills arm for harnesses with no skills mechanism of their own
 * (`context-file` delivery): an index of each skill's name and description
 * with the path of its SKILL.md, appended to the brief. It mirrors how native
 * skills work — the agent sees one line per skill and reads the body only if
 * it decides the skill applies — so the arm still measures guidance the agent
 * chose to use, not guidance forced into its context.
 */
export function renderSkillsIndex(
  installed: Array<{ bundle: ResolvedSkillBundle; dir: string }>,
): string {
  const lines: string[] = [
    "## Available skills",
    "",
    "Skills are folders of instructions for specific kinds of work. Each has a SKILL.md you can read when the skill is relevant to what you are doing; its folder may hold further reference files it points to.",
    "",
  ];
  for (const { bundle, dir } of installed) {
    for (const name of bundle.skillNames) {
      const file = join(dir, name, "SKILL.md");
      const text = existsSync(file) ? readFileSync(file, "utf8") : "";
      const description = (frontmatterField(text, "description") ?? "").replace(/\s+/g, " ");
      const title = frontmatterField(text, "name") ?? name;
      lines.push(
        `- ${bundle.source.skillPrefix}${title}: ${description.slice(0, 400)} (${file})`,
      );
    }
  }
  return lines.join("\n") + "\n";
}

/** Every known bundle's marker, used to detect leaks into the skills-off arm. */
const ALL_PREFIXES = Object.values(SKILL_BUNDLES).map((b) => b.skillPrefix);
const LEAK_PATTERNS = ["cloudflare", "wrangler", "workers-"];

/** What the session-start event must show for a cell in this skills arm. */
export function armExpectationFor(bundles: ResolvedSkillBundle[]): ArmExpectation {
  if (bundles.length === 0) {
    return {
      plugins: [],
      skillPrefixes: ALL_PREFIXES,
      leakPatterns: LEAK_PATTERNS,
      present: false,
    };
  }
  return {
    plugins: bundles.map((b) => b.source.pluginName),
    skillPrefixes: bundles.map((b) => b.source.skillPrefix),
    present: true,
  };
}
