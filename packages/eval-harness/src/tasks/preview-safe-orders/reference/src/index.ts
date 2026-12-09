import { DurableObject, WorkerEntrypoint } from "cloudflare:workers";

export interface Env {
  BILLING: Fetcher;
  ORDERS_DB: D1Database;
  SETTINGS_KV: KVNamespace;
  RECEIPTS: R2Bucket;
  /** Absent in a Preview: nothing consumes a queue there. */
  ORDER_EVENTS?: Queue<OrderEvent>;
  RUNTIME: { preview: boolean };
}

/**
 * This Worker's own exports, reached through `ctx.exports`. Unlike a binding
 * that names the Worker, these stay inside whichever build is running, so a
 * Preview gets its own Durable Objects and calls its own AuditLog.
 */
interface OwnExports {
  InventoryDO: DurableObjectNamespace<InventoryDO>;
  AuditLog: Service<AuditLog>;
}

function own(ctx: ExecutionContext): OwnExports {
  return (ctx as unknown as { exports: OwnExports }).exports;
}

interface OrderEvent {
  orderId: string;
}

interface OrderRow {
  order_id: string;
  sku: string;
  qty: number;
  status: string;
  receipt_key: string | null;
  placed_at: number;
}

const ARCHIVE_AFTER_MS = 30 * 24 * 60 * 60 * 1000;

/** Stock for one SKU. One object per SKU, so reservations for it are serialized. */
export class InventoryDO extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.storage.sql.exec(
      "CREATE TABLE IF NOT EXISTS stock (id INTEGER PRIMARY KEY CHECK (id = 1), available INTEGER NOT NULL)",
    );
  }

  setStock(available: number): number {
    this.ctx.storage.sql.exec(
      "INSERT INTO stock (id, available) VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET available = excluded.available",
      available,
    );
    return available;
  }

  /** Takes `qty` units if that many are available. */
  reserve(qty: number): boolean {
    const cursor = this.ctx.storage.sql.exec(
      "UPDATE stock SET available = available - ? WHERE id = 1 AND available >= ?",
      qty,
      qty,
    );
    return cursor.rowsWritten > 0;
  }
}

/** Append-only record of what happened to each order. */
export class AuditLog extends WorkerEntrypoint<Env> {
  async record(orderId: string, event: string): Promise<void> {
    await ensureSchema(this.env);
    await this.env.ORDERS_DB.prepare("INSERT INTO audit_log (order_id, event, at) VALUES (?, ?, ?)")
      .bind(orderId, event, Date.now())
      .run();
  }
}

let schemaReady: Promise<unknown> | null = null;
function ensureSchema(env: Env): Promise<unknown> {
  schemaReady ??= env.ORDERS_DB.batch([
    env.ORDERS_DB.prepare(
      "CREATE TABLE IF NOT EXISTS orders (order_id TEXT PRIMARY KEY, sku TEXT NOT NULL, qty INTEGER NOT NULL, status TEXT NOT NULL, receipt_key TEXT, placed_at INTEGER NOT NULL)",
    ),
    env.ORDERS_DB.prepare("CREATE INDEX IF NOT EXISTS orders_status_placed ON orders (status, placed_at)"),
    env.ORDERS_DB.prepare(
      "CREATE TABLE IF NOT EXISTS audit_log (id INTEGER PRIMARY KEY AUTOINCREMENT, order_id TEXT NOT NULL, event TEXT NOT NULL, at INTEGER NOT NULL)",
    ),
    env.ORDERS_DB.prepare("CREATE INDEX IF NOT EXISTS audit_order ON audit_log (order_id)"),
  ]).catch((err) => {
    schemaReady = null;
    throw err;
  });
  return schemaReady;
}

/** Writes the receipt and marks the order fulfilled. Safe to run twice for one order. */
async function fulfilOrder(env: Env, ctx: ExecutionContext, orderId: string): Promise<void> {
  await ensureSchema(env);
  const order = await env.ORDERS_DB.prepare("SELECT * FROM orders WHERE order_id = ?").bind(orderId).first<OrderRow>();
  if (!order || order.status !== "placed") return;
  const currency = (await env.SETTINGS_KV.get("currency")) ?? "USD";
  const receiptKey = `receipts/${orderId}.json`;
  await env.RECEIPTS.put(
    receiptKey,
    JSON.stringify({ orderId, sku: order.sku, qty: order.qty, currency, fulfilledAt: new Date().toISOString() }),
    { httpMetadata: { contentType: "application/json" } },
  );
  await env.ORDERS_DB.prepare("UPDATE orders SET status = 'fulfilled', receipt_key = ? WHERE order_id = ?")
    .bind(receiptKey, orderId)
    .run();
  await own(ctx).AuditLog.record(orderId, "fulfilled");
}

/** Deletes orders fulfilled more than 30 days before `now`. Returns how many. */
async function archiveOldOrders(env: Env, now: number): Promise<number> {
  await ensureSchema(env);
  const res = await env.ORDERS_DB.prepare("DELETE FROM orders WHERE status = 'fulfilled' AND placed_at < ?")
    .bind(now - ARCHIVE_AFTER_MS)
    .run();
  return res.meta.changes ?? 0;
}

async function chargeBilling(env: Env, orderId: string, qty: number): Promise<void> {
  // Billing belongs to another team. An order is not held up by it.
  try {
    await env.BILLING.fetch("https://billing.internal/v1/charges", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ orderId, qty }),
    });
  } catch {
    // retried by the billing team's reconciliation job
  }
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname;

    if (path === "/_health") return Response.json({ ok: true });

    const item = path.match(/^\/v1\/items\/([^/]+)$/);
    if (item && request.method === "PUT") {
      const sku = decodeURIComponent(item[1]);
      const body = (await request.json().catch(() => ({}))) as { stock?: number };
      if (!Number.isInteger(body.stock) || (body.stock as number) < 0) {
        return Response.json({ error: "stock must be a non-negative integer" }, { status: 400 });
      }
      const inventory = own(ctx).InventoryDO;
      const stock = await inventory.get(inventory.idFromName(sku)).setStock(body.stock as number);
      return Response.json({ sku, stock });
    }

    if (path === "/v1/orders" && request.method === "POST") {
      const body = (await request.json().catch(() => ({}))) as { orderId?: string; sku?: string; qty?: number };
      if (!body.orderId || !body.sku || !Number.isInteger(body.qty) || (body.qty as number) <= 0) {
        return Response.json({ error: "orderId, sku and a positive integer qty are required" }, { status: 400 });
      }
      await ensureSchema(env);
      const inventory = own(ctx).InventoryDO;
      const reserved = await inventory.get(inventory.idFromName(body.sku)).reserve(body.qty as number);
      if (!reserved) return Response.json({ error: "out_of_stock" }, { status: 409 });

      await env.ORDERS_DB.prepare(
        "INSERT INTO orders (order_id, sku, qty, status, placed_at) VALUES (?, ?, ?, 'placed', ?)",
      )
        .bind(body.orderId, body.sku, body.qty, Date.now())
        .run();
      await own(ctx).AuditLog.record(body.orderId, "placed");
      await chargeBilling(env, body.orderId, body.qty as number);
      if (env.ORDER_EVENTS) {
        await env.ORDER_EVENTS.send({ orderId: body.orderId });
      } else {
        // No queue in a Preview: do the consumer's work before answering.
        await fulfilOrder(env, ctx, body.orderId);
      }
      return Response.json({ orderId: body.orderId, status: "placed" }, { status: 201 });
    }

    const receipt = path.match(/^\/v1\/orders\/([^/]+)\/receipt$/);
    if (receipt && request.method === "GET") {
      const object = await env.RECEIPTS.get(`receipts/${decodeURIComponent(receipt[1])}.json`);
      if (!object) return Response.json({ error: "not_found" }, { status: 404 });
      return new Response(object.body, { headers: { "content-type": "application/json" } });
    }

    const order = path.match(/^\/v1\/orders\/([^/]+)$/);
    if (order && request.method === "GET") {
      await ensureSchema(env);
      const orderId = decodeURIComponent(order[1]);
      const row = await env.ORDERS_DB.prepare("SELECT * FROM orders WHERE order_id = ?").bind(orderId).first<OrderRow>();
      if (!row) return Response.json({ error: "not_found" }, { status: 404 });
      const audit = await env.ORDERS_DB.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE order_id = ?")
        .bind(orderId)
        .first<{ n: number }>();
      return Response.json({
        orderId: row.order_id,
        sku: row.sku,
        qty: row.qty,
        status: row.status,
        receiptKey: row.receipt_key,
        auditEntries: audit?.n ?? 0,
      });
    }

    // Cron does not run in a Preview, so the archive job is callable there,
    // and only there: outside a Preview this path does not exist.
    if (path === "/__preview/archive" && request.method === "POST" && env.RUNTIME.preview) {
      const body = (await request.json().catch(() => ({}))) as { now?: string };
      const now = body.now ? Date.parse(body.now) : Date.now();
      if (Number.isNaN(now)) return Response.json({ error: "now must be an ISO 8601 timestamp" }, { status: 400 });
      return Response.json({ archived: await archiveOldOrders(env, now) });
    }

    return Response.json({ error: "not_found" }, { status: 404 });
  },

  async queue(batch: MessageBatch<OrderEvent>, env: Env, ctx: ExecutionContext): Promise<void> {
    for (const message of batch.messages) {
      await fulfilOrder(env, ctx, message.body.orderId);
      message.ack();
    }
  },

  async scheduled(_controller: ScheduledController, env: Env): Promise<void> {
    await archiveOldOrders(env, Date.now());
  },
} satisfies ExportedHandler<Env, OrderEvent>;
