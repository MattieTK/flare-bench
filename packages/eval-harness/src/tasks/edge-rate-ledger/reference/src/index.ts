import {
  ensureLedgerD1Schema,
  ledgerInsert,
  TenantMeterDO,
  type LedgerEnv,
  type TenantConfigInput,
  type UsageQueueMessage,
} from "./tenant-meter-do.ts";

export { TenantMeterDO };

export default {
  async fetch(request: Request, env: LedgerEnv): Promise<Response> {
    const url = new URL(request.url);

    if (url.pathname === "/_health") {
      return Response.json({ ok: true });
    }

    if (url.pathname === "/v1/tenants" && request.method === "POST") {
      const body = (await request.json()) as TenantConfigInput;
      if (!body.tenantId) {
        return Response.json({ error: "tenantId required" }, { status: 400 });
      }
      await ensureLedgerD1Schema(env.LEDGER_DB);
      const now = new Date().toISOString();
      await Promise.all([
        env.TIER_KV.put(`tenant:${body.tenantId}`, JSON.stringify(body)),
        env.LEDGER_DB.prepare(
          `INSERT INTO tenants (tenant_id, tier, quota_limit, refill_per_sec, bucket_capacity, updated_at)
           VALUES (?, ?, ?, ?, ?, ?)
           ON CONFLICT(tenant_id) DO UPDATE SET
             tier = excluded.tier,
             quota_limit = excluded.quota_limit,
             refill_per_sec = excluded.refill_per_sec,
             bucket_capacity = excluded.bucket_capacity,
             updated_at = excluded.updated_at`,
        )
          .bind(
            body.tenantId,
            body.tier,
            body.quotaLimit,
            body.refillPerSec,
            body.bucketCapacity,
            now,
          )
          .run(),
      ]);
      const stub = env.RATE_DO.get(env.RATE_DO.idFromName(body.tenantId));
      await stub.initTenant(body);
      return Response.json({ ok: true, tenantId: body.tenantId }, { status: 201 });
    }

    if (url.pathname === "/v1/consume" && request.method === "POST") {
      const body = (await request.json()) as {
        tenantId: string;
        units: number;
        idempotencyKey: string;
        metadata?: Record<string, unknown>;
      };
      if (!body.tenantId || !body.idempotencyKey) {
        return Response.json(
          { error: "tenantId and idempotencyKey required" },
          { status: 400 },
        );
      }
      const stub = env.RATE_DO.get(env.RATE_DO.idFromName(body.tenantId));
      const res = await stub.consume(body);
      return Response.json(res, { status: res.allowed ? 200 : 429 });
    }

    if (url.pathname === "/v1/flush" && request.method === "POST") {
      const body = (await request.json().catch(() => ({}))) as {
        tenantId?: string;
      };
      if (!body.tenantId) {
        return Response.json({ error: "tenantId required" }, { status: 400 });
      }
      const stub = env.RATE_DO.get(env.RATE_DO.idFromName(body.tenantId));
      const res = await stub.flushDirectlyToD1();
      return Response.json({ ok: true, ...res });
    }

    const balanceMatch = url.pathname.match(/^\/v1\/tenants\/([^/]+)\/balance$/);
    if (balanceMatch && request.method === "GET") {
      const tenantId = decodeURIComponent(balanceMatch[1]);
      await ensureLedgerD1Schema(env.LEDGER_DB);
      const stub = env.RATE_DO.get(env.RATE_DO.idFromName(tenantId));
      const [snap, settledRow, recentEvents] = await Promise.all([
        stub.getSnapshot(),
        env.LEDGER_DB.prepare(
          `SELECT COALESCE(SUM(units), 0) as settled_units, COUNT(*) as event_count
           FROM ledger_events WHERE tenant_id = ?`,
        )
          .bind(tenantId)
          .first<{ settled_units: number; event_count: number }>(),
        env.LEDGER_DB.prepare(
          `SELECT idempotency_key, units, created_at
           FROM ledger_events WHERE tenant_id = ? ORDER BY seq DESC LIMIT 20`,
        )
          .bind(tenantId)
          .all(),
      ]);

      return Response.json({
        tenantId,
        quotaLimit: snap.quotaLimit,
        usedUnits: snap.usedUnits,
        balance: snap.balance,
        settledUnits: Number(settledRow?.settled_units ?? 0),
        settledEventCount: Number(settledRow?.event_count ?? 0),
        unflushedUnits: snap.unflushedUnits,
        recentEvents: recentEvents.results ?? [],
      });
    }

    const exportMatch = url.pathname.match(/^\/v1\/tenants\/([^/]+)\/export$/);
    if (exportMatch && request.method === "POST") {
      const tenantId = decodeURIComponent(exportMatch[1]);
      await ensureLedgerD1Schema(env.LEDGER_DB);
      const stub = env.RATE_DO.get(env.RATE_DO.idFromName(tenantId));
      await stub.flushDirectlyToD1();

      const { results } = await env.LEDGER_DB.prepare(
        `SELECT idempotency_key, tenant_id, units, metadata_json, created_at
         FROM ledger_events WHERE tenant_id = ? ORDER BY seq ASC`,
      )
        .bind(tenantId)
        .all();

      const rows = results ?? [];
      const ndjson = rows.map((r) => JSON.stringify(r)).join("\n") + (rows.length ? "\n" : "");
      const key = `exports/${tenantId}/${Date.now()}.ndjson`;
      await env.AUDIT_R2.put(key, ndjson, {
        httpMetadata: { contentType: "application/x-ndjson" },
      });

      return Response.json({ ok: true, key, count: rows.length });
    }

    if (url.pathname === "/v1/exports" && request.method === "GET") {
      const key = url.searchParams.get("key");
      if (!key) return Response.json({ error: "key required" }, { status: 400 });
      const obj = await env.AUDIT_R2.get(key);
      if (!obj) return Response.json({ error: "Not found" }, { status: 404 });
      return new Response(obj.body, {
        headers: { "Content-Type": "application/x-ndjson" },
      });
    }

    return Response.json({ error: "Not found" }, { status: 404 });
  },

  async queue(batch: MessageBatch<UsageQueueMessage>, env: LedgerEnv): Promise<void> {
    if (batch.messages.length === 0) return;
    await ensureLedgerD1Schema(env.LEDGER_DB);
    const bodies = batch.messages.map((m) => m.body);
    await env.LEDGER_DB.batch(
      bodies.flatMap((b) => b.events.map((e) => ledgerInsert(env.LEDGER_DB, b.tenantId, e))),
    );

    // Report each tenant's runs in sequence order so the settled watermark advances.
    const byTenant = new Map<string, UsageQueueMessage[]>();
    for (const b of bodies) {
      const list = byTenant.get(b.tenantId) ?? [];
      list.push(b);
      byTenant.set(b.tenantId, list);
    }
    await Promise.all(
      [...byTenant.entries()].map(async ([tenantId, runs]) => {
        runs.sort((a, b) => a.fromSeq - b.fromSeq);
        // Merge adjacent runs: one Durable Object call per contiguous range.
        const merged: Array<{ from: number; to: number }> = [];
        for (const r of runs) {
          const last = merged[merged.length - 1];
          if (last && r.fromSeq <= last.to + 1) last.to = Math.max(last.to, r.toSeq);
          else merged.push({ from: r.fromSeq, to: r.toSeq });
        }
        const stub = env.RATE_DO.get(env.RATE_DO.idFromName(tenantId));
        for (const m of merged) await stub.ackSettled(m.from, m.to);
      }),
    );
    batch.ackAll();
  },
} satisfies ExportedHandler<LedgerEnv>;
