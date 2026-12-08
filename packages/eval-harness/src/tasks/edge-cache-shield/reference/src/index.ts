import { OriginShieldDO, type ShieldEnv } from "./shield-do.ts";

export { OriginShieldDO };

const workerStats = {
  l1Hits: 0,
  rangeServed: 0,
};

function parseRangeHeader(
  rangeHeader: string,
  totalLength: number,
): { start: number; end: number } | null {
  const m = rangeHeader.match(/^bytes=(\d*)-(\d*)$/i);
  if (!m) return null;
  const start = m[1] ? Number(m[1]) : 0;
  const end = m[2] ? Math.min(totalLength - 1, Number(m[2])) : totalLength - 1;
  if (!Number.isFinite(start) || !Number.isFinite(end) || start > end) {
    return null;
  }
  return { start, end };
}

export default {
  async fetch(
    request: Request,
    env: ShieldEnv,
    ctx: ExecutionContext,
  ): Promise<Response> {
    const url = new URL(request.url);

    if (url.pathname === "/_health") {
      return Response.json({ ok: true });
    }

    if (url.pathname === "/admin/origins" && request.method === "POST") {
      const body = (await request.json()) as {
        originId: string;
        baseUrl: string;
      };
      if (!body.originId || !body.baseUrl) {
        return Response.json(
          { error: "originId and baseUrl required" },
          { status: 400 },
        );
      }
      await env.BREAKER_KV.put(
        `origin:${body.originId}`,
        body.baseUrl.replace(/\/$/, ""),
      );
      return Response.json({ ok: true, originId: body.originId });
    }

    if (url.pathname === "/admin/purge" && request.method === "POST") {
      const body = (await request.json()) as {
        tags?: string[];
        keys?: string[];
        originId?: string;
      };
      const doId = env.SHIELD_DO.idFromName(body.originId ?? "default-shield");
      const stub = env.SHIELD_DO.get(doId);
      const res = await stub.purge(body);
      await Promise.all(
        res.purgedUrls.map((u) => caches.default.delete(new Request(u))),
      );
      return Response.json({ purgedCount: res.purgedCount });
    }

    if (url.pathname === "/admin/stats" && request.method === "GET") {
      const originId = url.searchParams.get("originId") ?? "default-shield";
      const stub = env.SHIELD_DO.get(env.SHIELD_DO.idFromName(originId));
      const doStats = await stub.getStats();
      return Response.json({
        l1Hits: workerStats.l1Hits,
        rangeServed: workerStats.rangeServed,
        ...doStats,
      });
    }

    const cdnMatch = url.pathname.match(/^\/cdn\/([^/]+)(\/.*)?$/);
    if (cdnMatch && (request.method === "GET" || request.method === "HEAD")) {
      const originId = decodeURIComponent(cdnMatch[1]);
      const originPath = cdnMatch[2] || "/";
      const headerOrigin = request.headers.get("x-origin-base");
      const baseUrl =
        headerOrigin?.replace(/\/$/, "") ||
        (await env.BREAKER_KV.get(`origin:${originId}`));
      if (!baseUrl) {
        return Response.json(
          { error: `Unknown originId: ${originId}` },
          { status: 404 },
        );
      }

      const upstreamUrl = `${baseUrl}${originPath}${url.search}`;
      const cacheUrl = `${url.origin}/cdn/${originId}${originPath}${url.search}`;
      const cacheKeyStr = `${originId}:${originPath}${url.search}`;
      const l1CacheKey = new Request(cacheUrl, { method: "GET" });
      const rangeHeader = request.headers.get("range");

      const tagStub = env.SHIELD_DO.get(env.SHIELD_DO.idFromName(originId));

      if (rangeHeader) {
        let meta = await tagStub.getMeta(cacheKeyStr);
        if (!meta) {
          const fetched = await tagStub.fetchSingleflight({
            originId,
            cacheKey: cacheKeyStr,
            cacheUrl,
            upstreamUrl,
          });
          if (fetched.status !== 200 || !fetched.r2Key) {
            return new Response("Upstream unavailable", {
              status: fetched.status,
            });
          }
          meta = await tagStub.getMeta(cacheKeyStr);
        }

        if (meta && meta.r2Key) {
          const parsedRange = parseRangeHeader(rangeHeader, meta.byteLength);
          if (!parsedRange) {
            return new Response("Range Not Satisfiable", { status: 416 });
          }
          const length = parsedRange.end - parsedRange.start + 1;
          const r2Obj = await env.RESERVE_R2.get(meta.r2Key, {
            range: { offset: parsedRange.start, length },
          });
          if (r2Obj) {
            workerStats.rangeServed += 1;
            return new Response(r2Obj.body, {
              status: 206,
              headers: {
                "Content-Type": meta.contentType,
                "Content-Range": `bytes ${parsedRange.start}-${parsedRange.end}/${meta.byteLength}`,
                "Content-Length": String(length),
                "Accept-Ranges": "bytes",
                "X-Cache-Status": "RESERVE",
              },
            });
          }
        }
      }

      // L1 Cache API fast path (checks fresh max-age before falling through to singleflight / breaker)
      const l1Hit = await caches.default.match(l1CacheKey);
      if (l1Hit) {
        const storedAt = Number(l1Hit.headers.get("x-stored-at") ?? "0");
        const maxAgeMatch = (l1Hit.headers.get("cache-control") ?? "").match(/max-age=(\d+)/i);
        const maxAgeSec = maxAgeMatch ? Number(maxAgeMatch[1]) : 60;
        const isFresh = storedAt === 0 || Date.now() - storedAt <= maxAgeSec * 1000;
        if (isFresh) {
          workerStats.l1Hits += 1;
          const headers = new Headers(l1Hit.headers);
          headers.set("X-Cache-Status", "HIT");
          if (request.headers.get("if-none-match") === headers.get("etag")) {
            return new Response(null, { status: 304, headers });
          }
          return new Response(l1Hit.body, { status: l1Hit.status, headers });
        }
      }

      const shieldRes = await tagStub.fetchSingleflight({
        originId,
        cacheKey: cacheKeyStr,
        cacheUrl,
        upstreamUrl,
      });

      if (shieldRes.status !== 200 || !shieldRes.r2Key) {
        const errBody = shieldRes.bodyBase64
          ? atob(shieldRes.bodyBase64)
          : "Origin unavailable";
        return new Response(errBody, { status: shieldRes.status });
      }

      const r2Obj = await env.RESERVE_R2.get(shieldRes.r2Key);
      if (!r2Obj) {
        return new Response("Cache reserve miss", { status: 502 });
      }

      const outHeaders = new Headers({
        "Content-Type": shieldRes.contentType,
        ETag: shieldRes.etag,
        "Cache-Control": shieldRes.cacheControl,
        "Accept-Ranges": "bytes",
        "X-Stored-At": String(Date.now()),
        "X-Cache-Status": shieldRes.cacheStatus,
      });
      if (shieldRes.stale) {
        outHeaders.set("Warning", '110 - "Response is Stale"');
        outHeaders.set("Cache-Control", "public, max-age=1");
      }

      const bytes = await r2Obj.arrayBuffer();
      const resp = new Response(bytes, { status: 200, headers: outHeaders });

      if (!shieldRes.stale) {
        ctx.waitUntil(caches.default.put(l1CacheKey, resp.clone()));
      }

      if (request.headers.get("if-none-match") === shieldRes.etag) {
        return new Response(null, { status: 304, headers: outHeaders });
      }
      return resp;
    }

    return Response.json({ error: "Not found" }, { status: 404 });
  },
} satisfies ExportedHandler<ShieldEnv>;
