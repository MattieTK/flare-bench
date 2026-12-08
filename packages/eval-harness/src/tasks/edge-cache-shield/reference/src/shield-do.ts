import { DurableObject } from "cloudflare:workers";

export interface ShieldEnv {
  SHIELD_DO: DurableObjectNamespace<OriginShieldDO>;
  RESERVE_R2: R2Bucket;
  BREAKER_KV: KVNamespace;
}

export interface ShieldFetchResult {
  status: number;
  cacheStatus: "MISS" | "COALESCE" | "STALE" | "RESERVE";
  r2Key: string;
  contentType: string;
  etag: string;
  cacheControl: string;
  byteLength: number;
  tags: string[];
  stale: boolean;
  bodyBase64?: string;
}

export class OriginShieldDO extends DurableObject<ShieldEnv> {
  private inflight = new Map<
    string,
    { promise: Promise<ShieldFetchResult>; waiters: number }
  >();

  private stats = {
    singleflightCoalesced: 0,
    originFetches: 0,
    staleServed: 0,
  };

  constructor(ctx: DurableObjectState, env: ShieldEnv) {
    super(ctx, env);
    ctx.blockConcurrencyWhile(async () => {
      this.ctx.storage.sql.exec(`
        CREATE TABLE IF NOT EXISTS cache_index (
          cache_key TEXT PRIMARY KEY,
          cache_url TEXT NOT NULL,
          r2_key TEXT NOT NULL,
          content_type TEXT NOT NULL,
          etag TEXT NOT NULL,
          cache_control TEXT NOT NULL,
          byte_length INTEGER NOT NULL,
          max_age_sec INTEGER NOT NULL,
          swr_sec INTEGER NOT NULL,
          stored_at_ms INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS tag_mappings (
          tag TEXT NOT NULL,
          cache_key TEXT NOT NULL,
          PRIMARY KEY (tag, cache_key)
        );
        CREATE INDEX IF NOT EXISTS idx_tag_lookup ON tag_mappings(tag);
        CREATE TABLE IF NOT EXISTS origin_breakers (
          origin_id TEXT PRIMARY KEY,
          failures INTEGER NOT NULL DEFAULT 0,
          open_until_ms INTEGER NOT NULL DEFAULT 0
        );
      `);
    });
  }

  async getMeta(cacheKey: string): Promise<{
    r2Key: string;
    contentType: string;
    etag: string;
    cacheControl: string;
    byteLength: number;
    maxAgeSec: number;
    swrSec: number;
    storedAtMs: number;
  } | null> {
    const rows = this.ctx.storage.sql
      .exec<{
        r2_key: string;
        content_type: string;
        etag: string;
        cache_control: string;
        byte_length: number;
        max_age_sec: number;
        swr_sec: number;
        stored_at_ms: number;
      }>(`SELECT * FROM cache_index WHERE cache_key = ?`, cacheKey)
      .toArray();
    if (rows.length === 0) return null;
    const r = rows[0];
    return {
      r2Key: r.r2_key,
      contentType: r.content_type,
      etag: r.etag,
      cacheControl: r.cache_control,
      byteLength: r.byte_length,
      maxAgeSec: r.max_age_sec,
      swrSec: r.swr_sec,
      storedAtMs: r.stored_at_ms,
    };
  }

  async fetchSingleflight(input: {
    originId: string;
    cacheKey: string;
    cacheUrl: string;
    upstreamUrl: string;
    forceRevalidate?: boolean;
  }): Promise<ShieldFetchResult> {
    const existingMeta = !input.forceRevalidate
      ? await this.getMeta(input.cacheKey)
      : null;

    if (existingMeta) {
      const ageSec = (Date.now() - existingMeta.storedAtMs) / 1000;
      if (ageSec <= existingMeta.maxAgeSec) {
        return {
          status: 200,
          cacheStatus: "RESERVE",
          r2Key: existingMeta.r2Key,
          contentType: existingMeta.contentType,
          etag: existingMeta.etag,
          cacheControl: existingMeta.cacheControl,
          byteLength: existingMeta.byteLength,
          tags: [],
          stale: false,
        };
      }
    }

    const active = this.inflight.get(input.cacheKey);
    if (active) {
      active.waiters += 1;
      this.stats.singleflightCoalesced += 1;
      const leaderRes = await active.promise;
      return {
        ...leaderRes,
        cacheStatus: leaderRes.stale ? "STALE" : "COALESCE",
      };
    }

    const entry = {
      waiters: 0,
      promise: this.doOriginFetchWithFallback(input),
    };
    this.inflight.set(input.cacheKey, entry);
    try {
      return await entry.promise;
    } finally {
      this.inflight.delete(input.cacheKey);
    }
  }

  private async doOriginFetchWithFallback(input: {
    originId: string;
    cacheKey: string;
    cacheUrl: string;
    upstreamUrl: string;
  }): Promise<ShieldFetchResult> {
    this.stats.originFetches += 1;
    let upstreamRes: Response | null = null;
    let upstreamErr: unknown = null;

    try {
      upstreamRes = await fetch(input.upstreamUrl, {
        signal: AbortSignal.timeout(8000),
      });
    } catch (e) {
      upstreamErr = e;
    }

    if (upstreamRes && upstreamRes.ok) {
      const buf = new Uint8Array(await upstreamRes.arrayBuffer());
      const contentType =
        upstreamRes.headers.get("content-type") || "application/octet-stream";
      const etag =
        upstreamRes.headers.get("etag") ||
        `"${buf.byteLength}-${Date.now()}"`;
      const cacheControl =
        upstreamRes.headers.get("cache-control") ||
        "public, max-age=60, stale-while-revalidate=120";
      const surrogateRaw = upstreamRes.headers.get("surrogate-key") || "";
      const tags = surrogateRaw
        .split(/[\s,]+/)
        .map((t) => t.trim())
        .filter(Boolean);

      const maxAgeMatch = cacheControl.match(/max-age=(\d+)/i);
      const swrMatch = cacheControl.match(/stale-while-revalidate=(\d+)/i);
      const maxAgeSec = maxAgeMatch ? Number(maxAgeMatch[1]) : 60;
      const swrSec = swrMatch ? Number(swrMatch[1]) : 120;

      const r2Key = `reserve/${encodeURIComponent(input.cacheKey)}`;
      await this.env.RESERVE_R2.put(r2Key, buf, {
        httpMetadata: { contentType },
      });

      this.ctx.storage.sql.exec(
        `INSERT INTO cache_index (
          cache_key, cache_url, r2_key, content_type, etag, cache_control,
          byte_length, max_age_sec, swr_sec, stored_at_ms
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(cache_key) DO UPDATE SET
          cache_url = excluded.cache_url,
          r2_key = excluded.r2_key,
          content_type = excluded.content_type,
          etag = excluded.etag,
          cache_control = excluded.cache_control,
          byte_length = excluded.byte_length,
          max_age_sec = excluded.max_age_sec,
          swr_sec = excluded.swr_sec,
          stored_at_ms = excluded.stored_at_ms`,
        input.cacheKey,
        input.cacheUrl,
        r2Key,
        contentType,
        etag,
        cacheControl,
        buf.byteLength,
        maxAgeSec,
        swrSec,
        Date.now(),
      );

      this.ctx.storage.sql.exec(
        `DELETE FROM tag_mappings WHERE cache_key = ?`,
        input.cacheKey,
      );
      for (const tag of tags) {
        this.ctx.storage.sql.exec(
          `INSERT OR IGNORE INTO tag_mappings (tag, cache_key) VALUES (?, ?)`,
          tag,
          input.cacheKey,
        );
      }

      this.ctx.storage.sql.exec(
        `INSERT INTO origin_breakers (origin_id, failures, open_until_ms) VALUES (?, 0, 0)
         ON CONFLICT(origin_id) DO UPDATE SET failures = 0, open_until_ms = 0`,
        input.originId,
      );
      await this.env.BREAKER_KV.delete(`breaker:${input.originId}`);

      return {
        status: 200,
        cacheStatus: "MISS",
        r2Key,
        contentType,
        etag,
        cacheControl,
        byteLength: buf.byteLength,
        tags,
        stale: false,
      };
    }

    // Origin unhealthy: update circuit breaker & serve stale from R2 if available
    const curBreaker = this.ctx.storage.sql
      .exec<{ failures: number }>(
        `SELECT failures FROM origin_breakers WHERE origin_id = ?`,
        input.originId,
      )
      .toArray();
    const failures = (curBreaker[0]?.failures ?? 0) + 1;
    const openUntil = Date.now() + 10_000;
    this.ctx.storage.sql.exec(
      `INSERT INTO origin_breakers (origin_id, failures, open_until_ms) VALUES (?, ?, ?)
       ON CONFLICT(origin_id) DO UPDATE SET failures = excluded.failures, open_until_ms = excluded.open_until_ms`,
      input.originId,
      failures,
      openUntil,
    );
    await this.env.BREAKER_KV.put(
      `breaker:${input.originId}`,
      JSON.stringify({ failures, openUntil }),
      { expirationTtl: 60 },
    );

    const staleMeta = await this.getMeta(input.cacheKey);
    if (staleMeta) {
      this.stats.staleServed += 1;
      return {
        status: 200,
        cacheStatus: "STALE",
        r2Key: staleMeta.r2Key,
        contentType: staleMeta.contentType,
        etag: staleMeta.etag,
        cacheControl: staleMeta.cacheControl,
        byteLength: staleMeta.byteLength,
        tags: [],
        stale: true,
      };
    }

    return {
      status: upstreamRes?.status ?? 502,
      cacheStatus: "MISS",
      r2Key: "",
      contentType: "text/plain",
      etag: "",
      cacheControl: "no-store",
      byteLength: 0,
      tags: [],
      stale: false,
      bodyBase64: btoa(
        upstreamErr ? String(upstreamErr) : `Origin error ${upstreamRes?.status}`,
      ),
    };
  }

  async purge(input: {
    tags?: string[];
    keys?: string[];
  }): Promise<{ purgedCount: number; purgedUrls: string[] }> {
    const keySet = new Set<string>(input.keys ?? []);

    for (const tag of input.tags ?? []) {
      const tagged = this.ctx.storage.sql
        .exec<{ cache_key: string }>(
          `SELECT cache_key FROM tag_mappings WHERE tag = ?`,
          tag,
        )
        .toArray();
      for (const row of tagged) {
        keySet.add(row.cache_key);
      }
    }

    const purgedUrls: string[] = [];
    for (const key of keySet) {
      const meta = this.ctx.storage.sql
        .exec<{ cache_url: string; r2_key: string }>(
          `SELECT cache_url, r2_key FROM cache_index WHERE cache_key = ?`,
          key,
        )
        .toArray();
      for (const row of meta) {
        purgedUrls.push(row.cache_url);
        await this.env.RESERVE_R2.delete(row.r2_key);
      }
      this.ctx.storage.sql.exec(
        `DELETE FROM cache_index WHERE cache_key = ?`,
        key,
      );
      this.ctx.storage.sql.exec(
        `DELETE FROM tag_mappings WHERE cache_key = ?`,
        key,
      );
    }

    return { purgedCount: keySet.size, purgedUrls };
  }

  async getStats() {
    return this.stats;
  }
}
