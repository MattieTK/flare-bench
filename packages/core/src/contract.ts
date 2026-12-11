import { renderBudget } from "./efficiency-score.ts";
import { renderPeaks } from "./peak-throughput.ts";
import type { EvalTaskResult, EvalTaskSpec } from "./types.ts";

/**
 * The response contract of a task: every field, header and message a grader
 * reads, with what it means.
 *
 * A grader that tests `balance === 93` grades a guess unless the brief says
 * what `balance` is. The first pilot showed exactly that: four sessions on
 * two models all read "balance" as units consumed, the grader meant units
 * left, and a quarter of the correctness score measured a coin toss. So the
 * contract is data. It is rendered into the brief every agent receives, and
 * the harness records what the grader actually reads while it grades the
 * reference; a read the contract does not declare fails reference
 * verification. The grader cannot quietly depend on something the brief
 * never said.
 */
export interface ContractMessage {
  /**
   * `METHOD /path/:param` for HTTP, `WS /path` for messages a WebSocket
   * server sends. `*` matches the rest of the path.
   */
  endpoint: string;
  /** Which response this describes when an endpoint has several: "allowed", "over quota". */
  when?: string;
  status?: number;
  /** Field path → meaning. Dotted for nesting, `[]` for array elements. */
  fields?: Record<string, string>;
  /** Response header → meaning. Names are case-insensitive. */
  headers?: Record<string, string>;
  /**
   * What the body is when it is not a set of fields the app defines: a
   * passthrough of someone else's bytes, an NDJSON stream. Declares the body
   * as a whole, so any read of it is covered.
   */
  body?: string;
}

export interface ApiContract {
  messages: ContractMessage[];
  /** Behaviour the grader relies on that is not a field: request extras, thresholds, ordering. */
  rules?: string[];
}

/** One thing a grader read from the app's responses. */
export interface ContractRead {
  endpoint: string;
  kind: "field" | "header";
  path: string;
  /** Reads that found a value. */
  present: number;
  /** Reads that found nothing. */
  absent: number;
}

export interface ContractObservation {
  reads: ContractRead[];
  /** Reads the task's contract does not declare: a harness defect. */
  undeclared: string[];
  /** Declared fields the grader read and the app never returned. */
  neverReturned: string[];
}

function splitEndpoint(endpoint: string): { method: string; path: string } {
  const space = endpoint.indexOf(" ");
  return space === -1
    ? { method: "GET", path: endpoint }
    : { method: endpoint.slice(0, space).toUpperCase(), path: endpoint.slice(space + 1).trim() };
}

function endpointPattern(path: string): RegExp {
  const source = path
    .split("/")
    .map((segment) => {
      if (segment === "*") return ".*";
      if (segment.startsWith(":")) return "[^/]+";
      return segment.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    })
    .join("/");
  return new RegExp(`^${source}/?$`);
}

function specificity(path: string): number {
  // Literal segments outrank parameters, which outrank a wildcard.
  return path.split("/").reduce((n, s) => n + (s === "*" ? 0 : s.startsWith(":") ? 1 : 100), 0);
}

/**
 * The contract endpoint a request belongs to, or null. `WS` endpoints match
 * a GET to the same path (the upgrade request).
 */
export function matchEndpoint(contract: ApiContract | undefined, method: string, pathname: string): string | null {
  if (!contract) return null;
  const wanted = method.toUpperCase();
  let best: { endpoint: string; score: number } | null = null;
  for (const message of contract.messages) {
    const { method: m, path } = splitEndpoint(message.endpoint);
    if (m !== wanted) continue;
    if (!endpointPattern(path).test(pathname)) continue;
    const score = specificity(path);
    if (!best || score > best.score) best = { endpoint: message.endpoint, score };
  }
  return best?.endpoint ?? null;
}

function declaredFor(
  contract: ApiContract,
  endpoint: string,
): { fields: string[]; headers: string[]; wholeBody: boolean } {
  const fields: string[] = [];
  const headers: string[] = [];
  let wholeBody = false;
  for (const m of contract.messages) {
    if (m.endpoint !== endpoint) continue;
    fields.push(...Object.keys(m.fields ?? {}));
    headers.push(...Object.keys(m.headers ?? {}).map((h) => h.toLowerCase()));
    if (m.body) wholeBody = true;
  }
  return { fields, headers, wholeBody };
}

function within(inner: string, outer: string): boolean {
  return inner === outer || inner.startsWith(`${outer}.`) || inner.startsWith(`${outer}[]`);
}

/**
 * Whether a read is covered: it is a declared field, the parent of one, or
 * inside a declared field (a declared object is declared as a whole).
 */
export function isDeclaredRead(contract: ApiContract | undefined, read: ContractRead): boolean {
  if (!contract) return false;
  const declared = declaredFor(contract, read.endpoint);
  if (read.kind === "header") return declared.headers.includes(read.path.toLowerCase());
  return declared.wholeBody || declared.fields.some((f) => within(read.path, f) || within(f, read.path));
}

function label(read: ContractRead): string {
  return `${read.endpoint} ${read.kind === "header" ? `header ${read.path}` : read.path}`;
}

export function summarizeContractReads(contract: ApiContract | undefined, reads: ContractRead[]): ContractObservation {
  const undeclared = reads.filter((r) => !isDeclaredRead(contract, r)).map(label);
  const neverReturned = reads
    .filter((r) => r.present === 0 && r.absent > 0 && isDeclaredRead(contract, r))
    // A parent that is absent explains its children; report the outermost.
    .filter(
      (r, _, all) =>
        !all.some(
          (o) => o !== r && o.endpoint === r.endpoint && o.kind === r.kind && o.present === 0 && r.path !== o.path && within(r.path, o.path),
        ),
    )
    .map(label);
  return { reads, undeclared: [...new Set(undeclared)].sort(), neverReturned: [...new Set(neverReturned)].sort() };
}

/** The contract as the section of the brief that states it. */
export function renderContract(contract: ApiContract): string {
  const lines: string[] = [
    "Response contract",
    "",
    "Everything the grader reads from a response is listed here, with what it must mean. Field names are case-sensitive. Fields you add beyond these are ignored.",
    "",
  ];
  for (const m of contract.messages) {
    const qualifiers = [m.status !== undefined ? String(m.status) : "", m.when ?? ""].filter(Boolean).join(", ");
    lines.push(`${m.endpoint}${qualifiers ? ` -> ${qualifiers}` : ""}`);
    if (m.body) lines.push(`  - body: ${m.body}`);
    for (const [name, meaning] of Object.entries(m.fields ?? {})) lines.push(`  - ${name}: ${meaning}`);
    for (const [name, meaning] of Object.entries(m.headers ?? {})) lines.push(`  - header ${name}: ${meaning}`);
  }
  if (contract.rules?.length) {
    lines.push("", "Also graded:");
    for (const rule of contract.rules) lines.push(`- ${rule}`);
  }
  return lines.join("\n");
}

/** A task's full prompt: its description followed by its response contract. */
export function renderTaskPrompt(
  spec: Pick<EvalTaskSpec, "prompt" | "contract" | "budget" | "scale" | "peakSection" | "testing" | "testingSection">,
): string {
  const parts = [spec.prompt.trim()];
  if (spec.testing && spec.testingSection !== false) parts.push(spec.testing.trim());
  if (spec.contract) parts.push(renderContract(spec.contract));
  if (spec.scale?.peaks?.length && spec.peakSection !== false) parts.push(renderPeaks(spec.scale.peaks));
  if (spec.budget && spec.scale && spec.budget.stated !== false) {
    parts.push(renderBudget(spec.budget, spec.scale));
  }
  return parts.join("\n\n");
}

/** Problems with how a contract is written, for a unit test to fail on. */
export function validateContract(contract: ApiContract): string[] {
  const problems: string[] = [];
  const methods = new Set(["GET", "POST", "PUT", "PATCH", "DELETE", "WS"]);
  const seen = new Set<string>();
  for (const m of contract.messages) {
    const { method, path } = splitEndpoint(m.endpoint);
    if (!methods.has(method)) problems.push(`${m.endpoint}: unknown method`);
    if (!path.startsWith("/")) problems.push(`${m.endpoint}: path must start with /`);
    const key = `${m.endpoint}|${m.status ?? ""}|${m.when ?? ""}`;
    if (seen.has(key)) problems.push(`${m.endpoint}: declared twice with the same status and condition`);
    seen.add(key);
    if (!Object.keys(m.fields ?? {}).length && !Object.keys(m.headers ?? {}).length && !m.body && m.status === undefined) {
      problems.push(`${m.endpoint}: declares nothing`);
    }
    for (const [name, meaning] of [...Object.entries(m.fields ?? {}), ...Object.entries(m.headers ?? {})]) {
      if (meaning.trim().length < 3) problems.push(`${m.endpoint} ${name}: no meaning given`);
    }
  }
  return problems;
}

/**
 * What is wrong with a set of reference runs, as the benchmark's own defects:
 * a reference that does not pass, a grader reading what its contract does not
 * declare, or a reference that never returns something the contract declares.
 */
export function referenceProblems(results: EvalTaskResult[]): string[] {
  return results.flatMap((r) => [
    ...(r.status === "passed" ? [] : [`${r.taskId}: the reference did not pass (${r.status})`]),
    ...(r.contract ? [] : r.status === "error" ? [] : [`${r.taskId}: no contract observation was recorded`]),
    ...(r.contract?.undeclared ?? []).map((u) => `${r.taskId}: the grader reads ${u}, which the contract does not declare`),
    ...(r.contract?.neverReturned ?? []).map((u) => `${r.taskId}: the reference never returns ${u}, which the contract declares`),
  ]);
}
