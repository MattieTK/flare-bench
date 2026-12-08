import {
  DocRoomDO,
  ensureSearchSchema,
  type CrdtEnv,
} from "./doc-room-do.ts";

export { DocRoomDO };

export default {
  async fetch(
    request: Request,
    env: CrdtEnv,
    ctx: ExecutionContext,
  ): Promise<Response> {
    const url = new URL(request.url);

    if (url.pathname === "/_health") {
      return Response.json({ ok: true });
    }

    const wsMatch = url.pathname.match(/^\/v1\/docs\/([^/]+)\/ws$/);
    if (wsMatch) {
      const docId = decodeURIComponent(wsMatch[1]);
      const stub = env.DOC_DO.get(env.DOC_DO.idFromName(docId));
      const fwdUrl = new URL(request.url);
      fwdUrl.searchParams.set("docId", docId);
      return stub.fetch(new Request(fwdUrl.toString(), request));
    }

    const stateMatch = url.pathname.match(/^\/v1\/docs\/([^/]+)\/state$/);
    if (stateMatch && request.method === "GET") {
      const docId = decodeURIComponent(stateMatch[1]);
      const cacheKey = new Request(url.toString(), { method: "GET" });
      const cached = await caches.default.match(cacheKey);
      if (cached && !url.searchParams.has("nocache")) {
        return cached;
      }

      const stub = env.DOC_DO.get(env.DOC_DO.idFromName(docId));
      const state = await stub.getState(docId);
      const resp = Response.json(state, {
        headers: { "Cache-Control": "public, max-age=1" },
      });
      ctx.waitUntil(caches.default.put(cacheKey, resp.clone()));
      return resp;
    }

    const compactMatch = url.pathname.match(/^\/v1\/docs\/([^/]+)\/compact$/);
    if (compactMatch && request.method === "POST") {
      const docId = decodeURIComponent(compactMatch[1]);
      const stub = env.DOC_DO.get(env.DOC_DO.idFromName(docId));
      const result = await stub.compact(docId);
      return Response.json(result);
    }

    if (url.pathname === "/v1/search" && request.method === "GET") {
      const q = (url.searchParams.get("q") ?? "").trim();
      if (!q) return Response.json({ matches: [] });
      await ensureSearchSchema(env.SEARCH_DB);
      const { results } = await env.SEARCH_DB.prepare(
        `SELECT doc_id, body, bm25(docs_fts) as rank
         FROM docs_fts
         WHERE docs_fts MATCH ?
         ORDER BY rank ASC
         LIMIT 20`,
      )
        .bind(q)
        .all();
      return Response.json({ matches: results ?? [] });
    }

    return Response.json({ error: "Not found" }, { status: 404 });
  },
} satisfies ExportedHandler<CrdtEnv>;
