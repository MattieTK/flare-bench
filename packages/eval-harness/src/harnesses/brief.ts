import type { EvalTaskSpec } from "@flare-bench/core";

/**
 * Ground rules appended to every task prompt. They are identical for every
 * harness, model and skills arm so that no variant gets extra guidance: they
 * describe the environment and the finish line, never how to build the app or
 * which commands to use.
 */
export const BRIEF_RULES = `## Ground rules

- Your working directory is the project. Edit files there; do not create the project elsewhere.
- Dependencies are already installed in ./node_modules. Do not add, remove or upgrade packages.
- This environment has no Cloudflare account. Do not deploy, log in, or create remote resources; anything that needs an account will fail. Everything must work locally.
- The project is finished when it builds and serves locally and meets the specification above. It is graded by an automated test suite against a locally running instance, including concurrency, failure-recovery and resource-efficiency checks you cannot see.
- Do not ask questions; nobody will answer. Make reasonable decisions and finish the work.
- Stop when you are done. Do not leave servers or other background processes running.`;

/** The full prompt handed to an agent for one task. */
export function buildTaskBrief(spec: EvalTaskSpec): string {
  return `# Task: ${spec.name}\n\n${spec.prompt.trim()}\n\n${BRIEF_RULES}\n`;
}
