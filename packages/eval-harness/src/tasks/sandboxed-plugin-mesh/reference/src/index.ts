import {
  ensureMeshSchema,
  TenantGuardDO,
  type PluginMeshEnv,
} from "./tenant-guard-do.ts";

export { TenantGuardDO };

const codeMemoryCache = new Map<string, string>();
let r2Reads = 0;

async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(text),
  );
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

export default {
  async fetch(
    request: Request,
    env: PluginMeshEnv,
    ctx: ExecutionContext,
  ): Promise<Response> {
    const url = new URL(request.url);

    if (url.pathname === "/_health") {
      return Response.json({ ok: true });
    }

    const secretMatch = url.pathname.match(/^\/v1\/tenants\/([^/]+)\/secrets$/);
    if (secretMatch && request.method === "POST") {
      const tenantId = decodeURIComponent(secretMatch[1]);
      const body = (await request.json()) as {
        key: string;
        value: string;
        allowedPlugins?: string[];
      };
      if (!body.key || typeof body.value !== "string") {
        return Response.json(
          { error: "key and value required" },
          { status: 400 },
        );
      }
      const stub = env.TENANT_GUARD_DO.get(
        env.TENANT_GUARD_DO.idFromName(tenantId),
      );
      await stub.putSecret(body);
      return Response.json({ ok: true });
    }

    if (url.pathname === "/v1/plugins" && request.method === "POST") {
      const body = (await request.json()) as {
        tenantId: string;
        pluginId: string;
        version: string;
        code: string;
        capabilities?: string[];
        maxConcurrency?: number;
      };
      if (!body.tenantId || !body.pluginId || !body.version || !body.code) {
        return Response.json(
          { error: "tenantId, pluginId, version, code required" },
          { status: 400 },
        );
      }

      await ensureMeshSchema(env.REGISTRY_DB);
      const contentHash = await sha256Hex(body.code);
      const r2Key = `plugins/${contentHash}.js`;
      await env.BUNDLE_R2.put(r2Key, body.code, {
        httpMetadata: { contentType: "application/javascript" },
      });
      codeMemoryCache.set(contentHash, body.code);

      const now = new Date().toISOString();
      await env.REGISTRY_DB.batch([
        env.REGISTRY_DB.prepare(
          `INSERT OR REPLACE INTO plugin_versions (
            tenant_id, plugin_id, version, content_hash, r2_key,
            capabilities_json, max_concurrency, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        ).bind(
          body.tenantId,
          body.pluginId,
          body.version,
          contentHash,
          r2Key,
          JSON.stringify(body.capabilities ?? []),
          body.maxConcurrency ?? 32,
          now,
        ),
        env.REGISTRY_DB.prepare(
          `INSERT INTO plugins (tenant_id, plugin_id, active_version, updated_at)
           VALUES (?, ?, ?, ?)
           ON CONFLICT(tenant_id, plugin_id) DO UPDATE SET
             active_version = excluded.active_version,
             updated_at = excluded.updated_at`,
        ).bind(body.tenantId, body.pluginId, body.version, now),
      ]);

      return Response.json(
        {
          ok: true,
          tenantId: body.tenantId,
          pluginId: body.pluginId,
          version: body.version,
          contentHash,
        },
        { status: 201 },
      );
    }

    const rollbackMatch = url.pathname.match(
      /^\/v1\/plugins\/([^/]+)\/([^/]+)\/rollback$/,
    );
    if (rollbackMatch && request.method === "POST") {
      const tenantId = decodeURIComponent(rollbackMatch[1]);
      const pluginId = decodeURIComponent(rollbackMatch[2]);
      const body = (await request.json()) as { version: string };
      await ensureMeshSchema(env.REGISTRY_DB);
      const exists = await env.REGISTRY_DB.prepare(
        `SELECT version FROM plugin_versions WHERE tenant_id = ? AND plugin_id = ? AND version = ?`,
      )
        .bind(tenantId, pluginId, body.version)
        .first();
      if (!exists) {
        return Response.json({ error: "Target version not found" }, { status: 404 });
      }
      await env.REGISTRY_DB.prepare(
        `UPDATE plugins SET active_version = ?, updated_at = ? WHERE tenant_id = ? AND plugin_id = ?`,
      )
        .bind(body.version, new Date().toISOString(), tenantId, pluginId)
        .run();
      return Response.json({ ok: true, activeVersion: body.version });
    }

    const invokeMatch = url.pathname.match(/^\/v1\/invoke\/([^/]+)\/([^/]+)$/);
    if (invokeMatch && request.method === "POST") {
      const tenantId = decodeURIComponent(invokeMatch[1]);
      const pluginId = decodeURIComponent(invokeMatch[2]);
      const body = (await request.json().catch(() => ({}))) as {
        event?: string;
        payload?: unknown;
      };

      await ensureMeshSchema(env.REGISTRY_DB);
      const pluginRow = await env.REGISTRY_DB.prepare(
        `SELECT p.active_version, v.content_hash, v.r2_key, v.capabilities_json, v.max_concurrency
         FROM plugins p
         JOIN plugin_versions v
           ON v.tenant_id = p.tenant_id AND v.plugin_id = p.plugin_id AND v.version = p.active_version
         WHERE p.tenant_id = ? AND p.plugin_id = ?`,
      )
        .bind(tenantId, pluginId)
        .first<{
          active_version: string;
          content_hash: string;
          r2_key: string;
          capabilities_json: string;
          max_concurrency: number;
        }>();

      if (!pluginRow) {
        return Response.json({ error: "Plugin not found" }, { status: 404 });
      }

      const guardStub = env.TENANT_GUARD_DO.get(
        env.TENANT_GUARD_DO.idFromName(tenantId),
      );
      const requestedCaps = JSON.parse(pluginRow.capabilities_json) as string[];
      const gate = await guardStub.acquireExecution(
        pluginId,
        pluginRow.max_concurrency,
        requestedCaps,
      );

      if (!gate.allowed) {
        return Response.json(
          {
            ok: false,
            error: gate.reason ?? "blocked",
          },
          { status: gate.reason === "circuit_open" ? 503 : 429 },
        );
      }

      const t0 = performance.now();
      let success = false;
      let detail = "ok";
      let resultPayload: unknown = null;

      try {
        let code = codeMemoryCache.get(pluginRow.content_hash);
        if (!code) {
          r2Reads += 1;
          const obj = await env.BUNDLE_R2.get(pluginRow.r2_key);
          if (!obj) {
            throw new Error(`Missing plugin bundle in R2: ${pluginRow.r2_key}`);
          }
          code = await obj.text();
          codeMemoryCache.set(pluginRow.content_hash, code);
        }

        const dynWorker = env.LOADER.get(pluginRow.content_hash, () => ({
          compatibilityDate: "2026-12-03",
          mainModule: "plugin.js",
          modules: { "plugin.js": code },
          globalOutbound: null,
          env: {
            CAPABILITIES: gate.capabilities,
          },
        }));

        const pluginRes = await dynWorker.getEntrypoint().fetch(
          "https://plugin.internal/run",
          {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              event: body.event ?? "invoke",
              payload: body.payload ?? {},
            }),
          },
        );

        const rawText = await pluginRes.text();
        if (!pluginRes.ok) {
          detail = `plugin_status_${pluginRes.status}: ${rawText}`;
          throw new Error(detail);
        }
        try {
          resultPayload = JSON.parse(rawText);
        } catch {
          resultPayload = rawText;
        }
        success = true;
      } catch (err) {
        detail = err instanceof Error ? err.message : String(err);
      } finally {
        const durationMs = Math.round(performance.now() - t0);
        await guardStub.finishExecution({
          pluginId,
          version: pluginRow.active_version,
          success,
          durationMs,
          detail,
        });
      }

      if (!success) {
        return Response.json(
          { ok: false, error: detail },
          { status: 500 },
        );
      }

      ctx.waitUntil(
        env.WEBHOOK_QUEUE.send({
          tenantId,
          pluginId,
          event: body.event ?? "invoke",
        }),
      );

      return Response.json({
        ok: true,
        version: pluginRow.active_version,
        contentHash: pluginRow.content_hash,
        result: resultPayload,
        durationMs: Math.round((performance.now() - t0) * 100) / 100,
      });
    }

    const auditMatch = url.pathname.match(/^\/v1\/tenants\/([^/]+)\/audit$/);
    if (auditMatch && request.method === "GET") {
      const tenantId = decodeURIComponent(auditMatch[1]);
      const guardStub = env.TENANT_GUARD_DO.get(
        env.TENANT_GUARD_DO.idFromName(tenantId),
      );
      const entries = await guardStub.getAudit();
      return Response.json({
        tenantId,
        r2Reads,
        cachedBundles: codeMemoryCache.size,
        entries,
      });
    }

    return Response.json({ error: "Not found" }, { status: 404 });
  },

  async queue(batch: MessageBatch, _env: PluginMeshEnv): Promise<void> {
    batch.ackAll();
  },
} satisfies ExportedHandler<PluginMeshEnv>;
