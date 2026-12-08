import { DurableObject } from "cloudflare:workers";

export interface CrdtEnv {
  DOC_DO: DurableObjectNamespace<DocRoomDO>;
  SEARCH_DB: D1Database;
  SNAPSHOT_R2: R2Bucket;
}

export interface CrdtOpMessage {
  type: "op";
  opId: string;
  clientId: string;
  key: string;
  value: unknown;
  hlcTs: number;
}

export interface PresenceMessage {
  type: "presence";
  clientId: string;
  cursor: Record<string, unknown>;
}

let ftsReady: Promise<void> | null = null;
export async function ensureSearchSchema(db: D1Database): Promise<void> {
  if (!ftsReady) {
    ftsReady = (async () => {
      await db
        .prepare(
          `CREATE VIRTUAL TABLE IF NOT EXISTS docs_fts USING fts5(doc_id, body)`,
        )
        .run();
    })().catch((e) => {
      ftsReady = null;
      throw e;
    });
  }
  await ftsReady;
}

export class DocRoomDO extends DurableObject<CrdtEnv> {
  constructor(ctx: DurableObjectState, env: CrdtEnv) {
    super(ctx, env);
    ctx.blockConcurrencyWhile(async () => {
      this.ctx.storage.sql.exec(`
        CREATE TABLE IF NOT EXISTS doc_fields (
          field_key TEXT PRIMARY KEY,
          value_json TEXT NOT NULL,
          hlc_ts INTEGER NOT NULL,
          client_id TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS op_log (
          seq INTEGER PRIMARY KEY AUTOINCREMENT,
          op_id TEXT NOT NULL UNIQUE,
          field_key TEXT NOT NULL,
          value_json TEXT NOT NULL,
          hlc_ts INTEGER NOT NULL,
          client_id TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_op_log_seq ON op_log(seq);
        CREATE TABLE IF NOT EXISTS room_meta (
          meta_key TEXT PRIMARY KEY,
          meta_val TEXT NOT NULL
        );
      `);
    });
  }

  private getMeta(key: string, fallback = ""): string {
    const rows = this.ctx.storage.sql
      .exec<{ meta_val: string }>(
        `SELECT meta_val FROM room_meta WHERE meta_key = ?`,
        key,
      )
      .toArray();
    return rows.length > 0 ? rows[0].meta_val : fallback;
  }

  private setMeta(key: string, val: string): void {
    this.ctx.storage.sql.exec(
      `INSERT INTO room_meta (meta_key, meta_val) VALUES (?, ?)
       ON CONFLICT(meta_key) DO UPDATE SET meta_val = excluded.meta_val`,
      key,
      val,
    );
  }

  private getLatestSeq(): number {
    const r = this.ctx.storage.sql
      .exec<{ m: number | null }>(`SELECT MAX(seq) as m FROM op_log`)
      .one();
    const compacted = Number(this.getMeta("compacted_seq", "0"));
    return Math.max(compacted, Number(r.m ?? 0));
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const docId = url.searchParams.get("docId") || this.getMeta("doc_id", "default");
    if (docId) this.setMeta("doc_id", docId);

    if (request.headers.get("Upgrade") === "websocket") {
      const clientId = url.searchParams.get("clientId") || crypto.randomUUID();
      const sinceSeq = Number(url.searchParams.get("sinceSeq") || "0");
      const pair = new WebSocketPair();
      const [client, server] = Object.values(pair);

      this.ctx.acceptWebSocket(server, [clientId]);
      server.serializeAttachment({ clientId, docId });

      const currentState = await this.getState(docId);
      const missedOps = this.ctx.storage.sql
        .exec<{
          seq: number;
          op_id: string;
          field_key: string;
          value_json: string;
          hlc_ts: number;
          client_id: string;
        }>(`SELECT * FROM op_log WHERE seq > ? ORDER BY seq ASC LIMIT 500`, sinceSeq)
        .toArray();

      server.send(
        JSON.stringify({
          type: "sync",
          docId,
          seq: currentState.seq,
          fields: currentState.fields,
          ops: missedOps.map((o) => ({
            seq: o.seq,
            opId: o.op_id,
            key: o.field_key,
            value: JSON.parse(o.value_json),
            hlcTs: o.hlc_ts,
            clientId: o.client_id,
          })),
        }),
      );

      return new Response(null, { status: 101, webSocket: client });
    }

    return Response.json(await this.getState(docId));
  }

  async webSocketMessage(
    ws: WebSocket,
    message: string | ArrayBuffer,
  ): Promise<void> {
    const raw =
      typeof message === "string" ? message : new TextDecoder().decode(message);
    let parsed: CrdtOpMessage | PresenceMessage;
    try {
      parsed = JSON.parse(raw) as CrdtOpMessage | PresenceMessage;
    } catch {
      ws.send(JSON.stringify({ type: "error", error: "invalid_json" }));
      return;
    }

    if (parsed.type === "presence") {
      const payload = JSON.stringify({
        type: "presence",
        clientId: parsed.clientId,
        cursor: parsed.cursor,
      });
      for (const peer of this.ctx.getWebSockets()) {
        if (peer !== ws) {
          try {
            peer.send(payload);
          } catch {
            // ignore closed socket
          }
        }
      }
      return;
    }

    if (parsed.type === "op") {
      const applied = await this.applyOp(parsed);
      ws.send(
        JSON.stringify({
          type: "ack",
          opId: parsed.opId,
          seq: applied.seq,
          deduped: applied.deduped,
          applied: applied.won,
        }),
      );

      if (!applied.deduped) {
        const broadcast = JSON.stringify({
          type: "op",
          seq: applied.seq,
          opId: parsed.opId,
          key: parsed.key,
          value: parsed.value,
          hlcTs: parsed.hlcTs,
          clientId: parsed.clientId,
          applied: applied.won,
        });
        for (const peer of this.ctx.getWebSockets()) {
          try {
            peer.send(broadcast);
          } catch {
            // ignore closed socket
          }
        }
      }
    }
  }

  async webSocketClose(
    ws: WebSocket,
    code: number,
    reason: string,
  ): Promise<void> {
    try {
      ws.close(code, reason);
    } catch {
      // ignore
    }
  }

  async applyOp(op: CrdtOpMessage): Promise<{
    seq: number;
    deduped: boolean;
    won: boolean;
  }> {
    const existingOp = this.ctx.storage.sql
      .exec<{ seq: number }>(
        `SELECT seq FROM op_log WHERE op_id = ?`,
        op.opId,
      )
      .toArray();
    if (existingOp.length > 0) {
      return { seq: existingOp[0].seq, deduped: true, won: false };
    }

    const valueJson = JSON.stringify(op.value);
    const curRows = this.ctx.storage.sql
      .exec<{ hlc_ts: number; client_id: string }>(
        `SELECT hlc_ts, client_id FROM doc_fields WHERE field_key = ?`,
        op.key,
      )
      .toArray();

    let won = false;
    if (curRows.length === 0) {
      won = true;
    } else {
      const cur = curRows[0];
      if (
        op.hlcTs > cur.hlc_ts ||
        (op.hlcTs === cur.hlc_ts && op.clientId > cur.client_id)
      ) {
        won = true;
      }
    }

    if (won) {
      this.ctx.storage.sql.exec(
        `INSERT INTO doc_fields (field_key, value_json, hlc_ts, client_id)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(field_key) DO UPDATE SET
           value_json = excluded.value_json,
           hlc_ts = excluded.hlc_ts,
           client_id = excluded.client_id`,
        op.key,
        valueJson,
        op.hlcTs,
        op.clientId,
      );
    }

    this.ctx.storage.sql.exec(
      `INSERT INTO op_log (op_id, field_key, value_json, hlc_ts, client_id)
       VALUES (?, ?, ?, ?, ?)`,
      op.opId,
      op.key,
      valueJson,
      op.hlcTs,
      op.clientId,
    );

    const seqRow = this.ctx.storage.sql
      .exec<{ seq: number }>(`SELECT last_insert_rowid() as seq`)
      .one();

    const alarm = await this.ctx.storage.getAlarm();
    if (!alarm) {
      await this.ctx.storage.setAlarm(Date.now() + 2000);
    }

    return { seq: seqRow.seq, deduped: false, won };
  }

  async getState(docId?: string): Promise<{
    docId: string;
    seq: number;
    compactedSeq: number;
    opLogCount: number;
    fields: Record<string, unknown>;
    contentText: string;
    activeClients: string[];
  }> {
    const id = docId || this.getMeta("doc_id", "default");
    const rows = this.ctx.storage.sql
      .exec<{ field_key: string; value_json: string }>(
        `SELECT field_key, value_json FROM doc_fields ORDER BY field_key ASC`,
      )
      .toArray();

    const fields: Record<string, unknown> = {};
    const textParts: string[] = [];
    for (const r of rows) {
      const val = JSON.parse(r.value_json) as unknown;
      fields[r.field_key] = val;
      if (typeof val === "string") textParts.push(val);
      else textParts.push(JSON.stringify(val));
    }

    const opLogCount = this.ctx.storage.sql
      .exec<{ c: number }>(`SELECT COUNT(*) as c FROM op_log`)
      .one().c;

    const activeClients = this.ctx.getWebSockets().map((ws) => {
      const att = ws.deserializeAttachment() as { clientId?: string } | null;
      return att?.clientId ?? "anon";
    });

    return {
      docId: id,
      seq: this.getLatestSeq(),
      compactedSeq: Number(this.getMeta("compacted_seq", "0")),
      opLogCount,
      fields,
      contentText: textParts.join(" "),
      activeClients,
    };
  }

  async compact(docId?: string): Promise<{
    ok: true;
    compactedSeq: number;
    prunedOps: number;
    r2Key: string;
  }> {
    const id = docId || this.getMeta("doc_id", "default");
    this.setMeta("doc_id", id);

    const state = await this.getState(id);
    const maxSeq = state.seq;
    const r2Key = `snapshots/${id}/v-${maxSeq}.json`;

    await this.env.SNAPSHOT_R2.put(
      r2Key,
      JSON.stringify({
        docId: id,
        seq: maxSeq,
        fields: state.fields,
        compactedAt: new Date().toISOString(),
      }),
      { httpMetadata: { contentType: "application/json" } },
    );

    const beforeCount = this.ctx.storage.sql
      .exec<{ c: number }>(`SELECT COUNT(*) as c FROM op_log`)
      .one().c;

    if (maxSeq > 0) {
      this.ctx.storage.sql.exec(`DELETE FROM op_log WHERE seq <= ?`, maxSeq);
      this.setMeta("compacted_seq", String(maxSeq));
    }

    const afterCount = this.ctx.storage.sql
      .exec<{ c: number }>(`SELECT COUNT(*) as c FROM op_log`)
      .one().c;

    await ensureSearchSchema(this.env.SEARCH_DB);
    await this.env.SEARCH_DB.prepare(`DELETE FROM docs_fts WHERE doc_id = ?`)
      .bind(id)
      .run();
    await this.env.SEARCH_DB.prepare(
      `INSERT INTO docs_fts (doc_id, body) VALUES (?, ?)`,
    )
      .bind(id, state.contentText || id)
      .run();

    return {
      ok: true,
      compactedSeq: maxSeq,
      prunedOps: Math.max(0, beforeCount - afterCount),
      r2Key,
    };
  }

  async alarm(): Promise<void> {
    const opCount = this.ctx.storage.sql
      .exec<{ c: number }>(`SELECT COUNT(*) as c FROM op_log`)
      .one().c;
    if (opCount > 0) {
      await this.compact();
    }
  }
}
