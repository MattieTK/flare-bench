import { CHANGE_COUNTER_SQL, type SqliteChanges } from "@flare-bench/core";

/**
 * A second witness for Durable Object writes.
 *
 * The runtime's spans are the meter, and they stop at a ceiling (see
 * `span-ceiling.ts` in core). SQLite keeps its own count of the rows each
 * connection has changed, and the Local Explorer can run a query on a live
 * object's connection, so the harness asks every SQLite-backed object for
 * that count once, when the workload is over. It also reads which indexes
 * each table has, which is what relates SQLite's count to billed rows.
 *
 * Asking is not free of side effects: an object that had been evicted is
 * started again to answer, and its constructor runs. The spans of these
 * questions, and of anything a constructor did because of them, are removed
 * from the measurement by `withoutIntrospection`.
 */

/** Tables and their indexes; an index's `sql` is null when a PRIMARY KEY or UNIQUE constraint created it. */
export const SCHEMA_SQL =
  "SELECT type AS flare_bench_type, tbl_name AS flare_bench_table, sql AS flare_bench_sql FROM sqlite_master WHERE type IN ('table', 'index')";

export interface SqliteWitnessOptions {
  /** Objects asked before giving up on a complete count. */
  maxObjects?: number;
  fetch?: typeof fetch;
}

interface Envelope<T> {
  success?: boolean;
  result?: T;
  result_info?: { cursor?: string };
  errors?: unknown[];
}
interface Namespace {
  id: string;
  class?: string;
  use_sqlite?: boolean;
}
interface QueryResult {
  columns: string[];
  rows: unknown[][];
}

/**
 * Sums `total_changes()` over every SQLite-backed Durable Object the app has.
 *
 * Returns null when the explorer cannot be asked at all. `complete: false`
 * means there were more objects than `maxObjects`, and the sum covers only
 * the ones that were asked.
 */
export async function readSqliteChanges(apiBase: string, options: SqliteWitnessOptions = {}): Promise<SqliteChanges | null> {
  const maxObjects = options.maxObjects ?? 200;
  const doFetch = options.fetch ?? fetch;
  const call = async <T>(path: string, body?: unknown): Promise<Envelope<T>> => {
    const res = await doFetch(`${apiBase}${path}`, {
      method: body === undefined ? "GET" : "POST",
      headers: { "content-type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(15_000),
    });
    const parsed = (await res.json().catch(() => null)) as Envelope<T> | null;
    if (!res.ok || !parsed || parsed.success === false) {
      throw new Error(`Local explorer ${path} failed (${res.status})`);
    }
    return parsed;
  };

  try {
    const namespaces = ((await call<Namespace[]>("/workers/durable_objects/namespaces")).result ?? []).filter((n) => n.use_sqlite);
    const targets: Array<{ namespace: string; id: string }> = [];
    let complete = true;
    listing: for (const ns of namespaces) {
      let cursor = "";
      do {
        const page = await call<Array<{ id: string }>>(
          `/workers/durable_objects/namespaces/${encodeURIComponent(ns.id)}/objects?limit=1000${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`,
        );
        for (const object of page.result ?? []) {
          if (targets.length >= maxObjects) {
            complete = false;
            break listing;
          }
          targets.push({ namespace: ns.id, id: object.id });
        }
        cursor = page.result_info?.cursor ?? "";
      } while (cursor);
    }

    let rowChanges = 0;
    const indexes: Record<string, number> = {};
    // A few at a time: each question is a request to the app's own runtime.
    for (let i = 0; i < targets.length; i += 8) {
      const answers = await Promise.all(
        targets.slice(i, i + 8).map((t) =>
          call<QueryResult[]>(`/workers/durable_objects/namespaces/${encodeURIComponent(t.namespace)}/query`, {
            durable_object_id: t.id,
            queries: [{ sql: CHANGE_COUNTER_SQL }, { sql: SCHEMA_SQL }],
          }),
        ),
      );
      for (const answer of answers) {
        const [changes, schema] = answer.result ?? [];
        rowChanges += Number(changes?.rows?.[0]?.[0] ?? 0);
        const full: Record<string, number> = {};
        for (const [type, table, sql] of schema?.rows ?? []) {
          const key = String(table).toLowerCase();
          full[key] ??= 0;
          // A partial index has an entry only for some rows; it cannot be divided out.
          if (type === "index" && !(typeof sql === "string" && /\bWHERE\b/i.test(sql))) full[key]++;
        }
        // Objects of one class can differ (a migration that ran in some). Keep the fewest.
        for (const [key, count] of Object.entries(full)) {
          indexes[key] = key in indexes ? Math.min(indexes[key], count) : count;
        }
      }
    }
    return { rowChanges, objects: targets.length, complete, indexes };
  } catch {
    return null;
  }
}

/** The smallest page the explorer's route accepts (miniflare 5.20261203.0: `limit` must be 10 to 10,000). */
const SMALLEST_PAGE = 10;

/**
 * The Durable Objects that are the only one of their class: for each class
 * the app declares, the runtime is asked for its first few objects, and a
 * class that has exactly one is listed by that object's id.
 *
 * This is what lets the peak audit place a call the runtime recorded without
 * saying where it went (see `auditPeakThroughput` in core). The runtime
 * lists the objects that have a file in storage, so a class whose objects
 * keep nothing is never here. It also asks each object it lists for its
 * name, which starts one that was not running; ten per class is the fewest
 * the route will list. Returns an empty list when the explorer cannot be
 * asked.
 */
export async function readLoneObjects(apiBase: string, options: { fetch?: typeof fetch } = {}): Promise<string[]> {
  const doFetch = options.fetch ?? fetch;
  const call = async <T>(path: string): Promise<Envelope<T>> => {
    const res = await doFetch(`${apiBase}${path}`, {
      headers: { "content-type": "application/json" },
      signal: AbortSignal.timeout(15_000),
    });
    const parsed = (await res.json().catch(() => null)) as Envelope<T> | null;
    if (!res.ok || !parsed || parsed.success === false) throw new Error(`Local explorer ${path} failed (${res.status})`);
    return parsed;
  };
  try {
    const lone: string[] = [];
    for (const ns of (await call<Namespace[]>("/workers/durable_objects/namespaces")).result ?? []) {
      const page = await call<Array<{ id: string }>>(
        `/workers/durable_objects/namespaces/${encodeURIComponent(ns.id)}/objects?limit=${SMALLEST_PAGE}`,
      );
      const objects = page.result ?? [];
      if (objects.length === 1 && !page.result_info?.cursor) lone.push(objects[0].id);
    }
    return lone;
  } catch {
    return [];
  }
}
