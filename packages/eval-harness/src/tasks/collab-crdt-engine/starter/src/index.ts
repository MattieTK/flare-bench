import { DurableObject } from "cloudflare:workers";

export interface Env {
  DOC_DO: DurableObjectNamespace<DocRoomDO>;
  SEARCH_DB: D1Database;
  SNAPSHOT_R2: R2Bucket;
}

export class DocRoomDO extends DurableObject<Env> {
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
