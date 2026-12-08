import { DurableObject } from "cloudflare:workers";

export interface Env {
  TENANT_GUARD_DO: DurableObjectNamespace<TenantGuardDO>;
  REGISTRY_DB: D1Database;
  BUNDLE_R2: R2Bucket;
  WEBHOOK_QUEUE: Queue;
  LOADER: WorkerLoader;
}

export class TenantGuardDO extends DurableObject<Env> {
  async fetch(): Promise<Response> {
    return Response.json({ error: "Not implemented" }, { status: 501 });
  }
}

export default {
  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === "/_health") {
      return Response.json({ ok: true });
    }
    return Response.json({ error: "Not implemented" }, { status: 501 });
  },
  async queue(_batch: MessageBatch, _env: Env): Promise<void> {},
} satisfies ExportedHandler<Env>;
