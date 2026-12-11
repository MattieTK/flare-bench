import { DurableObject } from "cloudflare:workers";

export interface PluginMeshEnv {
  TENANT_GUARD_DO: DurableObjectNamespace<TenantGuardDO>;
  REGISTRY_DB: D1Database;
  BUNDLE_R2: R2Bucket;
  WEBHOOK_QUEUE: Queue<{ tenantId: string; pluginId: string; event: string }>;
  LOADER: WorkerLoader;
}

let meshDbReady: Promise<void> | null = null;
export async function ensureMeshSchema(db: D1Database): Promise<void> {
  if (!meshDbReady) {
    meshDbReady = (async () => {
      await db
        .prepare(
          `CREATE TABLE IF NOT EXISTS plugins (
            tenant_id TEXT NOT NULL,
            plugin_id TEXT NOT NULL,
            active_version TEXT NOT NULL,
            updated_at TEXT NOT NULL,
            PRIMARY KEY (tenant_id, plugin_id)
          )`,
        )
        .run();
      await db
        .prepare(
          `CREATE TABLE IF NOT EXISTS plugin_versions (
            tenant_id TEXT NOT NULL,
            plugin_id TEXT NOT NULL,
            version TEXT NOT NULL,
            content_hash TEXT NOT NULL,
            r2_key TEXT NOT NULL,
            capabilities_json TEXT NOT NULL,
            max_concurrency INTEGER NOT NULL DEFAULT 32,
            created_at TEXT NOT NULL,
            PRIMARY KEY (tenant_id, plugin_id, version)
          )`,
        )
        .run();
      await db
        .prepare(
          `CREATE INDEX IF NOT EXISTS idx_plugin_versions_hash ON plugin_versions(content_hash)`,
        )
        .run();
    })().catch((e) => {
      meshDbReady = null;
      throw e;
    });
  }
  await meshDbReady;
}

/** Audit entries retained per tenant. */
const AUDIT_SLOTS = 100;

export class TenantGuardDO extends DurableObject<PluginMeshEnv> {
  private activeSlots = new Map<string, number>();
  private auditSeq = 0;

  constructor(ctx: DurableObjectState, env: PluginMeshEnv) {
    super(ctx, env);
    ctx.blockConcurrencyWhile(async () => {
      this.ctx.storage.sql.exec(`
        CREATE TABLE IF NOT EXISTS secrets (
          secret_key TEXT PRIMARY KEY,
          secret_val TEXT NOT NULL,
          allowed_plugins_json TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS breakers (
          plugin_id TEXT PRIMARY KEY,
          failures INTEGER NOT NULL DEFAULT 0,
          open_until_ms INTEGER NOT NULL DEFAULT 0
        );
        -- A fixed ring of AUDIT_SLOTS rows: each execution overwrites the oldest
        -- slot, so the log stays bounded for one row written per execution
        -- (no insert + delete, no secondary index, no sqlite_sequence row).
        CREATE TABLE IF NOT EXISTS audit_log (
          slot INTEGER PRIMARY KEY,
          seq INTEGER NOT NULL,
          plugin_id TEXT NOT NULL,
          version TEXT NOT NULL,
          status TEXT NOT NULL,
          duration_ms INTEGER NOT NULL,
          detail TEXT NOT NULL,
          created_at TEXT NOT NULL
        );
      `);
      this.auditSeq = Number(
        this.ctx.storage.sql
          .exec<{ m: number | null }>(`SELECT MAX(seq) as m FROM audit_log`)
          .one().m ?? 0,
      );
    });
  }

  async putSecret(input: {
    key: string;
    value: string;
    allowedPlugins?: string[];
  }): Promise<{ ok: true }> {
    this.ctx.storage.sql.exec(
      `INSERT INTO secrets (secret_key, secret_val, allowed_plugins_json)
       VALUES (?, ?, ?)
       ON CONFLICT(secret_key) DO UPDATE SET
         secret_val = excluded.secret_val,
         allowed_plugins_json = excluded.allowed_plugins_json`,
      input.key,
      input.value,
      JSON.stringify(input.allowedPlugins ?? []),
    );
    return { ok: true };
  }

  async acquireExecution(
    pluginId: string,
    maxConcurrency: number,
    requestedCapabilities: string[],
  ): Promise<{
    allowed: boolean;
    reason?: "circuit_open" | "concurrency_limit";
    capabilities: Record<string, string>;
  }> {
    const now = Date.now();
    const breakerRows = this.ctx.storage.sql
      .exec<{ failures: number; open_until_ms: number }>(
        `SELECT failures, open_until_ms FROM breakers WHERE plugin_id = ?`,
        pluginId,
      )
      .toArray();
    if (breakerRows.length > 0 && breakerRows[0].open_until_ms > now) {
      return { allowed: false, reason: "circuit_open", capabilities: {} };
    }

    const active = this.activeSlots.get(pluginId) ?? 0;
    if (active >= maxConcurrency) {
      return { allowed: false, reason: "concurrency_limit", capabilities: {} };
    }
    this.activeSlots.set(pluginId, active + 1);

    // Filter only secrets explicitly authorized for this pluginId
    const secretRows = this.ctx.storage.sql
      .exec<{
        secret_key: string;
        secret_val: string;
        allowed_plugins_json: string;
      }>(`SELECT * FROM secrets`)
      .toArray();

    const capabilities: Record<string, string> = {};
    for (const s of secretRows) {
      const allowedPlugins = JSON.parse(s.allowed_plugins_json) as string[];
      const pluginPermitted = allowedPlugins.includes(pluginId);
      const capPermitted =
        requestedCapabilities.length === 0 ||
        requestedCapabilities.includes(s.secret_key);
      if (pluginPermitted && capPermitted) {
        capabilities[s.secret_key] = s.secret_val;
      }
    }

    return { allowed: true, capabilities };
  }

  async finishExecution(input: {
    pluginId: string;
    version: string;
    success: boolean;
    durationMs: number;
    detail: string;
  }): Promise<{ breakerTripped: boolean }> {
    const cur = this.activeSlots.get(input.pluginId) ?? 1;
    this.activeSlots.set(input.pluginId, Math.max(0, cur - 1));

    let breakerTripped = false;
    if (input.success) {
      // Only a breaker that has recorded failures needs resetting; the common
      // success path writes nothing.
      this.ctx.storage.sql.exec(
        `UPDATE breakers SET failures = 0, open_until_ms = 0
         WHERE plugin_id = ? AND (failures > 0 OR open_until_ms > 0)`,
        input.pluginId,
      );
    } else {
      const rows = this.ctx.storage.sql
        .exec<{ failures: number }>(
          `SELECT failures FROM breakers WHERE plugin_id = ?`,
          input.pluginId,
        )
        .toArray();
      const nextFailures = (rows[0]?.failures ?? 0) + 1;
      const openUntil = nextFailures >= 3 ? Date.now() + 20_000 : 0;
      breakerTripped = openUntil > 0;
      this.ctx.storage.sql.exec(
        `INSERT INTO breakers (plugin_id, failures, open_until_ms) VALUES (?, ?, ?)
         ON CONFLICT(plugin_id) DO UPDATE SET failures = excluded.failures, open_until_ms = excluded.open_until_ms`,
        input.pluginId,
        nextFailures,
        openUntil,
      );
    }

    const seq = ++this.auditSeq;
    this.ctx.storage.sql.exec(
      `INSERT INTO audit_log (slot, seq, plugin_id, version, status, duration_ms, detail, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(slot) DO UPDATE SET
         seq = excluded.seq,
         plugin_id = excluded.plugin_id,
         version = excluded.version,
         status = excluded.status,
         duration_ms = excluded.duration_ms,
         detail = excluded.detail,
         created_at = excluded.created_at`,
      seq % AUDIT_SLOTS,
      seq,
      input.pluginId,
      input.version,
      input.success ? "ok" : "error",
      input.durationMs,
      input.detail.slice(0, 300),
      new Date().toISOString(),
    );

    return { breakerTripped };
  }

  async getAudit(): Promise<
    Array<{
      plugin_id: string;
      version: string;
      status: string;
      duration_ms: number;
      detail: string;
      created_at: string;
    }>
  > {
    return this.ctx.storage.sql
      .exec<{
        plugin_id: string;
        version: string;
        status: string;
        duration_ms: number;
        detail: string;
        created_at: string;
      }>(`SELECT plugin_id, version, status, duration_ms, detail, created_at FROM audit_log ORDER BY seq DESC LIMIT 30`)
      .toArray();
  }
}
