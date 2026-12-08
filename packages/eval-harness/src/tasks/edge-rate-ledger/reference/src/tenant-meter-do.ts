import { DurableObject } from "cloudflare:workers";

export interface LedgerEnv {
  RATE_DO: DurableObjectNamespace<TenantMeterDO>;
  LEDGER_DB: D1Database;
  TIER_KV: KVNamespace;
  AUDIT_R2: R2Bucket;
  USAGE_QUEUE: Queue<UsageQueueMessage>;
}

export interface TenantConfigInput {
  tenantId: string;
  tier: "free" | "pro" | "enterprise";
  quotaLimit: number;
  refillPerSec: number;
  bucketCapacity: number;
}

export interface UsageQueueMessage {
  idempotencyKey: string;
  tenantId: string;
  units: number;
  metadataJson: string;
  createdAt: string;
}

export interface ConsumeResult {
  allowed: boolean;
  remaining: number;
  balance: number;
  deduped: boolean;
  retryAfterMs?: number;
}

let d1Ready: Promise<void> | null = null;
export async function ensureLedgerD1Schema(db: D1Database): Promise<void> {
  if (!d1Ready) {
    d1Ready = (async () => {
      await db
        .prepare(
          `CREATE TABLE IF NOT EXISTS tenants (
            tenant_id TEXT PRIMARY KEY,
            tier TEXT NOT NULL,
            quota_limit INTEGER NOT NULL,
            refill_per_sec REAL NOT NULL,
            bucket_capacity INTEGER NOT NULL,
            updated_at TEXT NOT NULL
          )`,
        )
        .run();
      await db
        .prepare(
          `CREATE TABLE IF NOT EXISTS ledger_events (
            idempotency_key TEXT PRIMARY KEY,
            tenant_id TEXT NOT NULL,
            units INTEGER NOT NULL,
            metadata_json TEXT NOT NULL,
            created_at TEXT NOT NULL
          )`,
        )
        .run();
      await db
        .prepare(
          `CREATE INDEX IF NOT EXISTS idx_ledger_tenant_ts ON ledger_events(tenant_id, created_at DESC)`,
        )
        .run();
    })().catch((e) => {
      d1Ready = null;
      throw e;
    });
  }
  await d1Ready;
}

export class TenantMeterDO extends DurableObject<LedgerEnv> {
  constructor(ctx: DurableObjectState, env: LedgerEnv) {
    super(ctx, env);
    ctx.blockConcurrencyWhile(async () => {
      this.ctx.storage.sql.exec(`
        CREATE TABLE IF NOT EXISTS meter_state (
          id INTEGER PRIMARY KEY CHECK (id = 1),
          tenant_id TEXT NOT NULL,
          tier TEXT NOT NULL,
          quota_limit INTEGER NOT NULL,
          used_units INTEGER NOT NULL,
          flushed_units INTEGER NOT NULL,
          tokens REAL NOT NULL,
          bucket_capacity INTEGER NOT NULL,
          refill_per_sec REAL NOT NULL,
          last_refill_ms INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS idempotency_keys (
          idem_key TEXT PRIMARY KEY,
          result_json TEXT NOT NULL,
          created_at INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS pending_events (
          seq INTEGER PRIMARY KEY AUTOINCREMENT,
          idem_key TEXT NOT NULL UNIQUE,
          tenant_id TEXT NOT NULL,
          units INTEGER NOT NULL,
          metadata_json TEXT NOT NULL,
          created_at TEXT NOT NULL,
          queued INTEGER NOT NULL DEFAULT 0
        );
        CREATE INDEX IF NOT EXISTS idx_pending_seq ON pending_events(seq);
      `);
    });
  }

  async initTenant(cfg: TenantConfigInput): Promise<{ ok: true }> {
    const now = Date.now();
    this.ctx.storage.sql.exec(
      `INSERT INTO meter_state (
        id, tenant_id, tier, quota_limit, used_units, flushed_units,
        tokens, bucket_capacity, refill_per_sec, last_refill_ms
      ) VALUES (1, ?, ?, ?, 0, 0, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        tenant_id = excluded.tenant_id,
        tier = excluded.tier,
        quota_limit = excluded.quota_limit,
        bucket_capacity = excluded.bucket_capacity,
        refill_per_sec = excluded.refill_per_sec,
        tokens = MIN(excluded.bucket_capacity, meter_state.tokens + (excluded.bucket_capacity - meter_state.bucket_capacity))`,
      cfg.tenantId,
      cfg.tier,
      cfg.quotaLimit,
      cfg.bucketCapacity,
      cfg.bucketCapacity,
      cfg.refillPerSec,
      now,
    );
    return { ok: true };
  }

  async consume(input: {
    tenantId: string;
    units: number;
    idempotencyKey: string;
    metadata?: Record<string, unknown>;
  }): Promise<ConsumeResult> {
    const existing = this.ctx.storage.sql
      .exec<{ result_json: string }>(
        `SELECT result_json FROM idempotency_keys WHERE idem_key = ?`,
        input.idempotencyKey,
      )
      .toArray();
    if (existing.length > 0) {
      const parsed = JSON.parse(existing[0].result_json) as ConsumeResult;
      return { ...parsed, deduped: true };
    }

    let stateRows = this.ctx.storage.sql
      .exec<{
        tenant_id: string;
        quota_limit: number;
        used_units: number;
        tokens: number;
        bucket_capacity: number;
        refill_per_sec: number;
        last_refill_ms: number;
      }>(`SELECT * FROM meter_state WHERE id = 1`)
      .toArray();

    if (stateRows.length === 0) {
      // Check KV fallback config
      const kvCfg = (await this.env.TIER_KV.get(
        `tenant:${input.tenantId}`,
        "json",
      )) as TenantConfigInput | null;
      if (!kvCfg) {
        return {
          allowed: false,
          remaining: 0,
          balance: 0,
          deduped: false,
          retryAfterMs: 1000,
        };
      }
      await this.initTenant(kvCfg);
      stateRows = this.ctx.storage.sql
        .exec<{
          tenant_id: string;
          quota_limit: number;
          used_units: number;
          tokens: number;
          bucket_capacity: number;
          refill_per_sec: number;
          last_refill_ms: number;
        }>(`SELECT * FROM meter_state WHERE id = 1`)
        .toArray();
    }

    const st = stateRows[0];
    const now = Date.now();
    const elapsedSec = Math.max(0, (now - st.last_refill_ms) / 1000);
    const refilledTokens = Math.min(
      st.bucket_capacity,
      st.tokens + elapsedSec * st.refill_per_sec,
    );

    const quotaRemaining = st.quota_limit - st.used_units;
    const units = Math.max(1, Math.floor(input.units));

    if (quotaRemaining < units) {
      const denied: ConsumeResult = {
        allowed: false,
        remaining: Math.max(0, quotaRemaining),
        balance: Math.max(0, quotaRemaining),
        deduped: false,
        retryAfterMs: 60_000,
      };
      return denied;
    }

    if (refilledTokens < units) {
      const needed = units - refilledTokens;
      const retryAfterMs =
        st.refill_per_sec > 0
          ? Math.ceil((needed / st.refill_per_sec) * 1000)
          : 1000;
      const denied: ConsumeResult = {
        allowed: false,
        remaining: Math.floor(Math.min(quotaRemaining, refilledTokens)),
        balance: quotaRemaining,
        deduped: false,
        retryAfterMs,
      };
      return denied;
    }

    const nextTokens = refilledTokens - units;
    const nextUsed = st.used_units + units;
    const nextBalance = st.quota_limit - nextUsed;
    const remaining = Math.floor(Math.min(nextBalance, nextTokens));

    const result: ConsumeResult = {
      allowed: true,
      remaining,
      balance: nextBalance,
      deduped: false,
    };

    const metadataJson = JSON.stringify(input.metadata ?? {});
    const createdAt = new Date(now).toISOString();

    this.ctx.storage.sql.exec(
      `UPDATE meter_state SET used_units = ?, tokens = ?, last_refill_ms = ? WHERE id = 1`,
      nextUsed,
      nextTokens,
      now,
    );
    this.ctx.storage.sql.exec(
      `INSERT INTO idempotency_keys (idem_key, result_json, created_at) VALUES (?, ?, ?)`,
      input.idempotencyKey,
      JSON.stringify(result),
      now,
    );
    this.ctx.storage.sql.exec(
      `INSERT OR IGNORE INTO pending_events (idem_key, tenant_id, units, metadata_json, created_at) VALUES (?, ?, ?, ?, ?)`,
      input.idempotencyKey,
      st.tenant_id,
      units,
      metadataJson,
      createdAt,
    );

    const pendingCount = this.ctx.storage.sql
      .exec<{ c: number }>(`SELECT COUNT(*) as c FROM pending_events WHERE queued = 0`)
      .one().c;

    if (pendingCount >= 25) {
      await this.dispatchPendingToQueue();
    } else {
      const alarm = await this.ctx.storage.getAlarm();
      if (!alarm) {
        await this.ctx.storage.setAlarm(now + 1200);
      }
    }

    return result;
  }

  async dispatchPendingToQueue(): Promise<number> {
    const rows = this.ctx.storage.sql
      .exec<{
        seq: number;
        idem_key: string;
        tenant_id: string;
        units: number;
        metadata_json: string;
        created_at: string;
      }>(`SELECT * FROM pending_events WHERE queued = 0 ORDER BY seq ASC LIMIT 50`)
      .toArray();
    if (rows.length === 0) return 0;

    await this.env.USAGE_QUEUE.sendBatch(
      rows.map((r) => ({
        body: {
          idempotencyKey: r.idem_key,
          tenantId: r.tenant_id,
          units: r.units,
          metadataJson: r.metadata_json,
          createdAt: r.created_at,
        },
      })),
    );

    const maxSeq = rows[rows.length - 1].seq;
    this.ctx.storage.sql.exec(
      `UPDATE pending_events SET queued = 1 WHERE seq <= ?`,
      maxSeq,
    );
    return rows.length;
  }

  async ackSettled(idemKeys: string[]): Promise<void> {
    let settledUnits = 0;
    for (const k of idemKeys) {
      const row = this.ctx.storage.sql
        .exec<{ units: number }>(
          `SELECT units FROM pending_events WHERE idem_key = ?`,
          k,
        )
        .toArray();
      if (row.length > 0) {
        settledUnits += row[0].units;
        this.ctx.storage.sql.exec(
          `DELETE FROM pending_events WHERE idem_key = ?`,
          k,
        );
      }
    }
    if (settledUnits > 0) {
      this.ctx.storage.sql.exec(
        `UPDATE meter_state SET flushed_units = flushed_units + ? WHERE id = 1`,
        settledUnits,
      );
    }
  }

  async flushDirectlyToD1(): Promise<{ flushed: number }> {
    const rows = this.ctx.storage.sql
      .exec<{
        seq: number;
        idem_key: string;
        tenant_id: string;
        units: number;
        metadata_json: string;
        created_at: string;
      }>(`SELECT * FROM pending_events ORDER BY seq ASC`)
      .toArray();
    if (rows.length === 0) return { flushed: 0 };

    await ensureLedgerD1Schema(this.env.LEDGER_DB);
    const stmts = rows.map((r) =>
      this.env.LEDGER_DB.prepare(
        `INSERT OR IGNORE INTO ledger_events (idempotency_key, tenant_id, units, metadata_json, created_at)
         VALUES (?, ?, ?, ?, ?)`,
      ).bind(r.idem_key, r.tenant_id, r.units, r.metadata_json, r.created_at),
    );
    await this.env.LEDGER_DB.batch(stmts);

    const maxSeq = rows[rows.length - 1].seq;
    const sumUnits = rows.reduce((s, r) => s + r.units, 0);
    this.ctx.storage.sql.exec(
      `DELETE FROM pending_events WHERE seq <= ?`,
      maxSeq,
    );
    this.ctx.storage.sql.exec(
      `UPDATE meter_state SET flushed_units = flushed_units + ? WHERE id = 1`,
      sumUnits,
    );
    return { flushed: rows.length };
  }

  async getSnapshot(): Promise<{
    quotaLimit: number;
    usedUnits: number;
    unflushedUnits: number;
    tokens: number;
    balance: number;
  }> {
    const rows = this.ctx.storage.sql
      .exec<{
        quota_limit: number;
        used_units: number;
        tokens: number;
      }>(`SELECT quota_limit, used_units, tokens FROM meter_state WHERE id = 1`)
      .toArray();
    const pending = this.ctx.storage.sql
      .exec<{ s: number | null }>(`SELECT SUM(units) as s FROM pending_events`)
      .one();

    if (rows.length === 0) {
      return {
        quotaLimit: 0,
        usedUnits: 0,
        unflushedUnits: 0,
        tokens: 0,
        balance: 0,
      };
    }
    const r = rows[0];
    return {
      quotaLimit: r.quota_limit,
      usedUnits: r.used_units,
      unflushedUnits: Number(pending.s ?? 0),
      tokens: Math.floor(r.tokens),
      balance: r.quota_limit - r.used_units,
    };
  }

  async alarm(): Promise<void> {
    await this.flushDirectlyToD1();
  }
}
