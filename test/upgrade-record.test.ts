import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { copyStateWithoutRecord } from "../packages/eval-harness/src/runner.ts";

const made: string[] = [];
afterEach(() => {
  for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** A stopped app's state directory as the runtime lays it out, one file per store. */
function state(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), "flare-bench-state-"));
  made.push(root);
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(join(root, path, ".."), { recursive: true });
    writeFileSync(join(root, path), content);
  }
  return root;
}

describe("copyStateWithoutRecord", () => {
  it("carries the data over and leaves the predecessor's spans and logs behind", () => {
    const from = state({
      "v3/do/points-ledger-Ledger/abc.sqlite": "entries",
      "v3/do/points-ledger-Ledger/metadata.sqlite": "names",
      "v3/kv/miniflare-KVNamespaceObject/metadata.sqlite": "kv",
      "v3/observability/miniflare-wobs-trace-store/abc.sqlite": "spans",
    });
    const to = join(state({}), ".cloudflare", "state");
    copyStateWithoutRecord(from, to);
    expect(readFileSync(join(to, "v3/do/points-ledger-Ledger/abc.sqlite"), "utf8")).toBe("entries");
    expect(readFileSync(join(to, "v3/do/points-ledger-Ledger/metadata.sqlite"), "utf8")).toBe("names");
    expect(existsSync(join(to, "v3/kv/miniflare-KVNamespaceObject/metadata.sqlite"))).toBe(true);
    expect(existsSync(join(to, "v3/observability"))).toBe(false);
  });

  it("replaces whatever the workspace had, record included", () => {
    const from = state({ "v3/do/points-ledger-Ledger/abc.sqlite": "production" });
    const to = state({
      "v3/do/points-ledger-Ledger/abc.sqlite": "a session's own test data",
      "v3/do/points-ledger-Account/def.sqlite": "more of it",
      "v3/observability/miniflare-wobs-trace-store/abc.sqlite": "the session's spans",
    });
    copyStateWithoutRecord(from, to);
    expect(readFileSync(join(to, "v3/do/points-ledger-Ledger/abc.sqlite"), "utf8")).toBe("production");
    expect(existsSync(join(to, "v3/do/points-ledger-Account"))).toBe(false);
    expect(existsSync(join(to, "v3/observability"))).toBe(false);
  });

  it("keeps a store an app happens to call observability", () => {
    const from = state({ "v3/do/observability/abc.sqlite": "the app's own" });
    const to = join(state({}), "state");
    copyStateWithoutRecord(from, to);
    expect(existsSync(join(to, "v3/do/observability/abc.sqlite"))).toBe(true);
  });
});
