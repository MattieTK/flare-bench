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

export interface UsageEvent {
  seq: number;
  idempotencyKey: string;
  units: number;
  metadataJson: string;
  createdAt: string;
}

/**
 * One message carries a contiguous run of a tenant's events. Queues bill three
 * operations per message (write, read, delete) per 64 KB, so a batch in one
 * message costs the same as a single event sent alone.
 */
export interface UsageQueueMessage {
  tenantId: string;
  fromSeq: number;
  toSeq: number;
  events: UsageEvent[];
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
      await db.batch([
        db.prepare(
          `CREATE TABLE IF NOT EXISTS tenants (
            tenant_id TEXT PRIMARY KEY,
            tier TEXT NOT NULL,
            quota_limit INTEGER NOT NULL,
            refill_per_sec REAL NOT NULL,
            bucket_capacity INTEGER NOT NULL,
            updated_at TEXT NOT NULL
          )`,
        ),
        // Clustered on (tenant_id, seq): the Durable Object's sequence number is
        // unique per tenant and time-ordered, so the primary key alone gives
        // idempotent inserts, per-tenant range reads and "most recent" with no
        // secondary index. Every extra index is another row written per event.
        db.prepare(
          `CREATE TABLE IF NOT EXISTS ledger_events (
            tenant_id TEXT NOT NULL,
            seq INTEGER NOT NULL,
            idempotency_key TEXT NOT NULL,
            units INTEGER NOT NULL,
            metadata_json TEXT NOT NULL,
            created_at TEXT NOT NULL,
            PRIMARY KEY (tenant_id, seq)
          ) WITHOUT ROWID`,
        ),
      ]);
    })().catch((e) => {
      d1Ready = null;
      throw e;
    });
  }
  await d1Ready;
}

export function ledgerInsert(db: D1Database, tenantId: string, e: UsageEvent): D1PreparedStatement {
  return db
    .prepare(
      `INSERT OR IGNORE INTO ledger_events (tenant_id, seq, idempotency_key, units, metadata_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    )
    .bind(tenantId, e.seq, e.idempotencyKey, e.units, e.metadataJson, e.createdAt);
}

interface MeterRow extends Record<string, SqlStorageValue> {
  tenant_id: string;
  quota_limit: number;
  used_units: number;
  tokens: number;
  bucket_capacity: number;
  refill_per_sec: number;
  last_refill_ms: number;
  last_seq: number;
  queued_seq: number;
  settled_seq: number;
}

interface EventRow extends Record<string, SqlStorageValue> {
  seq: number;
  idem_key: string;
  units: number;
  metadata_json: string;
  created_at: string;
}

/** Unqueued events that trigger a dispatch to the queue. */
const DISPATCH_THRESHOLD = 25;
/** Events per queue message, and a byte budget that stays inside one 64 KB billing chunk. */
const MAX_EVENTS_PER_MESSAGE = 50;
const MAX_MESSAGE_CHARS = 48_000;
/** The alarm settles whatever the queue has not, this long after the first unsettled event. */
const ALARM_DELAY_MS = 2_000;
/** Idempotency keys are honoured for this long after an event is settled. */
const IDEMPOTENCY_RETENTION_MS = 24 * 60 * 60 * 1000;
const PRUNE_BATCH = 500;

/**
 * Per-tenant meter. Each accepted consume writes one state row and one event
 * row (plus its unique-key index entry). Progress through the pipeline is two
 * watermarks on the state row (`queued_seq`, `settled_seq`) rather than a flag
 * per event, so dispatching and settling a batch rewrites one row, not the batch.
 */
export class TenantMeterDO extends DurableObject<LedgerEnv> {
  private alarmArmed = false;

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
          tokens REAL NOT NULL,
          bucket_capacity INTEGER NOT NULL,
          refill_per_sec REAL NOT NULL,
          last_refill_ms INTEGER NOT NULL,
          last_seq INTEGER NOT NULL DEFAULT 0,
          queued_seq INTEGER NOT NULL DEFAULT 0,
          settled_seq INTEGER NOT NULL DEFAULT 0
        );
        CREATE TABLE IF NOT EXISTS events (
          seq INTEGER PRIMARY KEY,
          idem_key TEXT NOT NULL UNIQUE,
          units INTEGER NOT NULL,
          metadata_json TEXT NOT NULL,
          created_at TEXT NOT NULL,
          remaining INTEGER NOT NULL,
          balance INTEGER NOT NULL
        );
      `);
    });
  }

  private readState(): MeterRow | null {
    const rows = this.ctx.storage.sql
      .exec<MeterRow>(
        `SELECT tenant_id, quota_limit, used_units, tokens, bucket_capacity, refill_per_sec,
                last_refill_ms, last_seq, queued_seq, settled_seq
         FROM meter_state WHERE id = 1`,
      )
      .toArray();
    return rows[0] ?? null;
  }

  async initTenant(cfg: TenantConfigInput): Promise<{ ok: true }> {
    const now = Date.now();
    this.ctx.storage.sql.exec(
      `INSERT INTO meter_state (
        id, tenant_id, tier, quota_limit, used_units,
        tokens, bucket_capacity, refill_per_sec, last_refill_ms
      ) VALUES (1, ?, ?, ?, 0, ?, ?, ?, ?)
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
    const replay = this.ctx.storage.sql
      .exec<{ remaining: number; balance: number }>(
        `SELECT remaining, balance FROM events WHERE idem_key = ?`,
        input.idempotencyKey,
      )
      .toArray();
    if (replay.length > 0) {
      return {
        allowed: true,
        remaining: replay[0].remaining,
        balance: replay[0].balance,
        deduped: true,
      };
    }

    let st = this.readState();
    if (!st) {
      // First call to an object that was never initialised: fall back to KV config.
      const kvCfg = (await this.env.TIER_KV.get(
        `tenant:${input.tenantId}`,
        "json",
      )) as TenantConfigInput | null;
      if (!kvCfg) {
        return { allowed: false, remaining: 0, balance: 0, deduped: false, retryAfterMs: 1000 };
      }
      await this.initTenant(kvCfg);
      st = this.readState();
      if (!st) {
        return { allowed: false, remaining: 0, balance: 0, deduped: false, retryAfterMs: 1000 };
      }
    }

    const now = Date.now();
    const elapsedSec = Math.max(0, (now - st.last_refill_ms) / 1000);
    const refilledTokens = Math.min(
      st.bucket_capacity,
      st.tokens + elapsedSec * st.refill_per_sec,
    );
    const quotaRemaining = st.quota_limit - st.used_units;
    const units = Math.max(1, Math.floor(input.units));

    if (quotaRemaining < units) {
      return {
        allowed: false,
        remaining: Math.max(0, quotaRemaining),
        balance: Math.max(0, quotaRemaining),
        deduped: false,
        retryAfterMs: 60_000,
      };
    }

    if (refilledTokens < units) {
      const needed = units - refilledTokens;
      return {
        allowed: false,
        remaining: Math.floor(Math.min(quotaRemaining, refilledTokens)),
        balance: quotaRemaining,
        deduped: false,
        retryAfterMs:
          st.refill_per_sec > 0 ? Math.ceil((needed / st.refill_per_sec) * 1000) : 1000,
      };
    }

    const nextTokens = refilledTokens - units;
    const nextUsed = st.used_units + units;
    const balance = st.quota_limit - nextUsed;
    const remaining = Math.floor(Math.min(balance, nextTokens));
    const seq = st.last_seq + 1;

    // No await between these two statements: they commit together.
    this.ctx.storage.sql.exec(
      `UPDATE meter_state SET used_units = ?, tokens = ?, last_refill_ms = ?, last_seq = ? WHERE id = 1`,
      nextUsed,
      nextTokens,
      now,
      seq,
    );
    this.ctx.storage.sql.exec(
      `INSERT INTO events (seq, idem_key, units, metadata_json, created_at, remaining, balance)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      seq,
      input.idempotencyKey,
      units,
      JSON.stringify(input.metadata ?? {}),
      new Date(now).toISOString(),
      remaining,
      balance,
    );

    if (seq - st.queued_seq >= DISPATCH_THRESHOLD) {
      await this.dispatchPendingToQueue();
    }
    if (!this.alarmArmed) {
      this.alarmArmed = true;
      await this.ctx.storage.setAlarm(now + ALARM_DELAY_MS);
    }

    return { allowed: true, remaining, balance, deduped: false };
  }

  private eventsAfter(seq: number, limit: number): EventRow[] {
    return this.ctx.storage.sql
      .exec<EventRow>(
        `SELECT seq, idem_key, units, metadata_json, created_at
         FROM events WHERE seq > ? ORDER BY seq ASC LIMIT ?`,
        seq,
        limit,
      )
      .toArray();
  }

  async dispatchPendingToQueue(): Promise<number> {
    const st = this.readState();
    if (!st || st.queued_seq >= st.last_seq) return 0;
    const rows = this.eventsAfter(st.queued_seq, 400);
    if (rows.length === 0) return 0;

    const messages: Array<{ body: UsageQueueMessage }> = [];
    let current: UsageEvent[] = [];
    let chars = 0;
    const close = () => {
      if (current.length === 0) return;
      messages.push({
        body: {
          tenantId: st.tenant_id,
          fromSeq: current[0].seq,
          toSeq: current[current.length - 1].seq,
          events: current,
        },
      });
      current = [];
      chars = 0;
    };
    for (const r of rows) {
      const size = r.metadata_json.length + r.idem_key.length + 96;
      if (current.length >= MAX_EVENTS_PER_MESSAGE || chars + size > MAX_MESSAGE_CHARS) close();
      current.push({
        seq: r.seq,
        idempotencyKey: r.idem_key,
        units: r.units,
        metadataJson: r.metadata_json,
        createdAt: r.created_at,
      });
      chars += size;
    }
    close();

    // Advance the watermark before yielding so a consume that runs while the
    // send is in flight does not dispatch the same events again. If the send
    // fails the events are still unsettled and the alarm writes them directly.
    this.ctx.storage.sql.exec(
      `UPDATE meter_state SET queued_seq = ? WHERE id = 1`,
      rows[rows.length - 1].seq,
    );
    await this.env.USAGE_QUEUE.sendBatch(messages);
    return rows.length;
  }

  /**
   * The queue consumer reports a contiguous run as written to D1. The settled
   * watermark only moves when the run joins it; an out-of-order run is left for
   * the alarm, whose direct write is idempotent.
   */
  async ackSettled(fromSeq: number, toSeq: number): Promise<void> {
    this.ctx.storage.sql.exec(
      `UPDATE meter_state SET settled_seq = ?
       WHERE id = 1 AND ? <= settled_seq + 1 AND ? > settled_seq`,
      toSeq,
      fromSeq,
      toSeq,
    );
  }

  async flushDirectlyToD1(): Promise<{ flushed: number }> {
    const st = this.readState();
    if (!st || st.settled_seq >= st.last_seq) return { flushed: 0 };

    let flushed = 0;
    let cursor = st.settled_seq;
    await ensureLedgerD1Schema(this.env.LEDGER_DB);
    while (true) {
      const rows = this.eventsAfter(cursor, 100);
      if (rows.length === 0) break;
      await this.env.LEDGER_DB.batch(
        rows.map((r) =>
          ledgerInsert(this.env.LEDGER_DB, st.tenant_id, {
            seq: r.seq,
            idempotencyKey: r.idem_key,
            units: r.units,
            metadataJson: r.metadata_json,
            createdAt: r.created_at,
          }),
        ),
      );
      cursor = rows[rows.length - 1].seq;
      flushed += rows.length;
      this.ctx.storage.sql.exec(
        `UPDATE meter_state
         SET settled_seq = MAX(settled_seq, ?), queued_seq = MAX(queued_seq, ?)
         WHERE id = 1`,
        cursor,
        cursor,
      );
      if (rows.length < 100) break;
    }
    return { flushed };
  }

  async getSnapshot(): Promise<{
    quotaLimit: number;
    usedUnits: number;
    unflushedUnits: number;
    tokens: number;
    balance: number;
  }> {
    const st = this.readState();
    if (!st) {
      return { quotaLimit: 0, usedUnits: 0, unflushedUnits: 0, tokens: 0, balance: 0 };
    }
    const pending =
      st.settled_seq >= st.last_seq
        ? 0
        : Number(
            this.ctx.storage.sql
              .exec<{ s: number | null }>(
                `SELECT SUM(units) as s FROM events WHERE seq > ?`,
                st.settled_seq,
              )
              .one().s ?? 0,
          );
    return {
      quotaLimit: st.quota_limit,
      usedUnits: st.used_units,
      unflushedUnits: pending,
      tokens: Math.floor(st.tokens),
      balance: st.quota_limit - st.used_units,
    };
  }

  /** Drops settled events whose idempotency window has passed. Returns true when more remain. */
  private pruneExpired(settledSeq: number): boolean {
    const oldest = this.ctx.storage.sql
      .exec<{ seq: number; created_at: string }>(
        `SELECT seq, created_at FROM events ORDER BY seq ASC LIMIT 1`,
      )
      .toArray()[0];
    const cutoff = new Date(Date.now() - IDEMPOTENCY_RETENTION_MS).toISOString();
    if (!oldest || oldest.seq > settledSeq || oldest.created_at >= cutoff) return false;
    const upTo = Math.min(settledSeq, oldest.seq + PRUNE_BATCH - 1);
    this.ctx.storage.sql.exec(
      `DELETE FROM events WHERE seq <= ? AND created_at < ?`,
      upTo,
      cutoff,
    );
    return upTo < settledSeq;
  }

  async alarm(): Promise<void> {
    this.alarmArmed = false;
    await this.flushDirectlyToD1();
    const st = this.readState();
    if (st && this.pruneExpired(st.settled_seq)) {
      this.alarmArmed = true;
      await this.ctx.storage.setAlarm(Date.now() + ALARM_DELAY_MS);
    }
  }
}
