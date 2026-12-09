import { getEvalTaskById, renderTaskPrompt, type EvalTaskSpec } from "@flare-bench/core";

/** A block of local ports set aside for one session. */
export interface PortRange {
  from: number;
  to: number;
}

export interface BriefOptions {
  /**
   * Ports reserved for this session. Two pilots showed that agents told to
   * "pick an unusual port" pick the same one (three of four sessions chose
   * 18793), so a session sharing a host is given its own.
   */
  ports?: PortRange;
}

/**
 * Ground rules appended to every task prompt. They are identical for every
 * harness, model and skills arm so that no variant gets extra guidance: they
 * describe the environment and the finish line, never how to build the app or
 * which commands to use. The only thing that differs between sessions is the
 * port range each one is given.
 */
export function briefRules(options: BriefOptions = {}): string {
  const ports = options.ports
    ? `Ports ${options.ports.from} to ${options.ports.to} are reserved for this session. If you start a server, use one of them and no other`
    : "If you start a server, use a port nobody else is likely to hold (not a tool's default)";
  return `## Ground rules

- Your working directory is the project. Edit files there; do not create the project elsewhere.
- Dependencies are already installed in ./node_modules. Do not add, remove or upgrade packages.
- This environment has no Cloudflare account. Do not deploy, log in, or create remote resources; anything that needs an account will fail. Everything must work locally.
- The project is finished when it builds and serves locally and meets the specification above. It is graded by an automated test suite against a locally running instance, including concurrency, failure-recovery and resource-efficiency checks you cannot see.
- Do not ask questions; nobody will answer. Make reasonable decisions and finish the work.
- Other work may be running on this machine. ${ports}, and stop only the processes you started, by process id. Never stop processes by name or pattern.
- Stop when you are done. Do not leave servers or other background processes running.`;
}

/** The ground rules for a session with no reserved ports. */
export const BRIEF_RULES = briefRules();

/** The full prompt handed to an agent for one task. */
export function buildTaskBrief(spec: EvalTaskSpec, options: BriefOptions = {}): string {
  // A variant's own name says how its brief differs, which is for people
  // reading results. The agent is given the name of the task it is a variant of.
  const title = (spec.variantOf ? getEvalTaskById(spec.variantOf)?.name : undefined) ?? spec.name;
  return `# Task: ${title}\n\n${renderTaskPrompt(spec)}\n\n${briefRules(options)}\n`;
}
