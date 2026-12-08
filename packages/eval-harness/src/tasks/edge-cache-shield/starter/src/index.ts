import { DurableObject } from "cloudflare:workers";

export interface Env {
  SHIELD_DO: DurableObjectNamespace<OriginShieldDO>;
  RESERVE_R2: R2Bucket;
  BREAKER_KV: KVNamespace;
}

export class OriginShieldDO extends DurableObject<Env> {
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
} satisfies ExportedHandler<Env>;
