import { join } from "node:path";
import type { CheckResult } from "@flare-bench/core";
import { computeLatencyHistogram } from "../../metrics.ts";
import type { GraderContext, GraderResult, TaskGraderModule } from "../../types.ts";

const TASK_ID = "collab-crdt-engine";

interface WsSession {
  ws: WebSocket;
  messages: Array<Record<string, unknown>>;
  sendOp: (op: {
    opId: string;
    clientId: string;
    key: string;
    value: unknown;
    hlcTs: number;
  }) => Promise<number>;
  close: () => void;
}

const WS_ENDPOINT = "WS /v1/docs/:docId/ws";

async function openWsSession(
  wsUrl: string,
  observe: GraderContext["observe"],
): Promise<WsSession> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl);
    const messages: Array<Record<string, unknown>> = [];
    const ackWaiters = new Map<string, { res: (ms: number) => void; t0: number }>();

    const timeout = setTimeout(() => {
      reject(new Error(`WS connect timeout: ${wsUrl}`));
    }, 8000);

    ws.addEventListener("message", (ev) => {
      try {
        const parsed = observe(WS_ENDPOINT, JSON.parse(String(ev.data)) as Record<string, unknown>);
        messages.push(parsed);
        if (parsed.type === "ack" && typeof parsed.opId === "string") {
          const w = ackWaiters.get(parsed.opId);
          if (w) {
            ackWaiters.delete(parsed.opId);
            w.res(performance.now() - w.t0);
          }
        }
      } catch {
        // ignore
      }
    });

    ws.addEventListener("open", () => {
      clearTimeout(timeout);
      resolve({
        ws,
        messages,
        sendOp: (op) =>
          new Promise((resAck, rejAck) => {
            const timer = setTimeout(() => {
              ackWaiters.delete(op.opId);
              rejAck(new Error(`ACK timeout for ${op.opId}`));
            }, 5000);
            ackWaiters.set(op.opId, {
              t0: performance.now(),
              res: (ms) => {
                clearTimeout(timer);
                resAck(ms);
              },
            });
            ws.send(JSON.stringify({ type: "op", ...op }));
          }),
        close: () => {
          try {
            ws.close();
          } catch {
            // ignore
          }
        },
      });
    });

    ws.addEventListener("error", () => {
      clearTimeout(timeout);
      reject(new Error(`WS connection error to ${wsUrl}`));
    });
  });
}

export const collabCrdtEngineTask: TaskGraderModule = {
  taskId: TASK_ID,
  starterDir: join(import.meta.dirname, "starter"),
  referenceDir: join(import.meta.dirname, "reference"),

  async grade(ctx: GraderContext): Promise<GraderResult> {
    const checks: CheckResult[] = [];
    const wsBase = ctx.baseUrl.replace(/^http/i, "ws");
    const docId = `doc-crdt-${Date.now()}`;

    // 1. Connect 3 concurrent WebSocket clients + send conflicting out-of-order LWW ops
    const tWs = Date.now();
    const s1 = await openWsSession(`${wsBase}/v1/docs/${docId}/ws?clientId=alice&sinceSeq=0`, ctx.observe);
    const s2 = await openWsSession(`${wsBase}/v1/docs/${docId}/ws?clientId=bob&sinceSeq=0`, ctx.observe);
    const s3 = await openWsSession(`${wsBase}/v1/docs/${docId}/ws?clientId=carol&sinceSeq=0`, ctx.observe);

    try {
      // Conflicting HLC ops arriving out of order on shared field "title"
      // Bob sends hlc=200 FIRST, Alice sends stale hlc=100 SECOND -> Bob's hlc=200 MUST win!
      await s2.sendOp({
        opId: "op-bob-200",
        clientId: "bob",
        key: "title",
        value: "Cloudflare Edge CRDT Spec",
        hlcTs: 200,
      });
      await s1.sendOp({
        opId: "op-alice-100",
        clientId: "alice",
        key: "title",
        value: "Stale Draft Title",
        hlcTs: 100,
      });
      // Tie-breaker test: same hlc=300, "carol" > "alice"
      await s3.sendOp({
        opId: "op-carol-tie",
        clientId: "carol",
        key: "summary",
        value: "Deterministic distributed consensus with WebSocket Hibernation",
        hlcTs: 300,
      });
      await s1.sendOp({
        opId: "op-alice-tie",
        clientId: "alice",
        key: "summary",
        value: "Lost Tie Value",
        hlcTs: 300,
      });
      // Duplicate opId test
      await s2.sendOp({
        opId: "op-bob-200",
        clientId: "bob",
        key: "title",
        value: "Mutated Replay Attempt",
        hlcTs: 9999,
      });

      const stateRes = await fetch(`${ctx.baseUrl}/v1/docs/${docId}/state?nocache=1`);
      const stateJson = (await stateRes.json()) as {
        seq: number;
        fields: Record<string, unknown>;
      };

      const converged =
        stateJson.fields.title === "Cloudflare Edge CRDT Spec" &&
        stateJson.fields.summary ===
          "Deterministic distributed consensus with WebSocket Hibernation";

      checks.push({
        id: "conc-crdt-lww",
        name: "Concurrent out-of-order LWW + tie-break + opId dedupe converge deterministically",
        category: "concurrency",
        passed: converged,
        weight: 4,
        durationMs: Date.now() - tWs,
        detail: JSON.stringify(stateJson.fields),
      });

      // 2. Reconnect gap-sync sinceSeq=1
      const tGap = Date.now();
      const s4 = await openWsSession(
        `${wsBase}/v1/docs/${docId}/ws?clientId=dave&sinceSeq=1`, ctx.observe);
      await new Promise((r) => setTimeout(r, 150));
      const syncMsg = s4.messages.find((m) => m.type === "sync") as
        | { ops?: Array<{ seq: number }> }
        | undefined;
      s4.close();

      const missedCount = syncMsg?.ops?.length ?? 0;
      const allGtOne = (syncMsg?.ops ?? []).every((o) => o.seq > 1);
      checks.push({
        id: "func-gap-sync",
        name: "Reconnect sinceSeq=1 replays exact missed tail operations",
        category: "functional",
        passed: missedCount >= 2 && allGtOne,
        weight: 2,
        durationMs: Date.now() - tGap,
        detail: `replayed=${missedCount}, allGtOne=${allGtOne}`,
      });

      // 3. Throughput benchmark: 150 rapid WebSocket CRDT ops
      const samples: number[] = [];
      let errors = 0;
      const endEdit = ctx.meter.begin("edit");
      const tBenchStart = performance.now();
      for (let i = 0; i < 150; i++) {
        const sender = i % 3 === 0 ? s1 : i % 3 === 1 ? s2 : s3;
        const cid = i % 3 === 0 ? "alice" : i % 3 === 1 ? "bob" : "carol";
        try {
          const ackMs = await sender.sendOp({
            opId: `bench-op-${i}`,
            clientId: cid,
            key: `section_${i % 10}`,
            value: `Section content revision ${i}`,
            hlcTs: 1000 + i,
          });
          samples.push(ackMs);
        } catch {
          errors += 1;
        }
      }
      const benchDur = performance.now() - tBenchStart;
      endEdit(150);
      const latency = computeLatencyHistogram(samples, errors, benchDur);

      // 4. Snapshot compaction to R2 + DO SQLite pruning + D1 FTS5 full-text search
      const tCompact = Date.now();
      const endCompact = ctx.meter.begin("compact");
      const compactRes = await fetch(`${ctx.baseUrl}/v1/docs/${docId}/compact`, {
        method: "POST",
      });
      endCompact(1);
      const compactJson = (await compactRes.json().catch(() => ({}))) as {
        ok?: boolean;
        prunedOps?: number;
        r2Key?: string;
      };
      const postCompactState = (await (
        await fetch(`${ctx.baseUrl}/v1/docs/${docId}/state?nocache=1`)
      ).json()) as { opLogCount: number };

      checks.push({
        id: "fault-compaction-prune",
        name: "Compaction saves snapshot to R2 and prunes DO SQLite op_log to 0",
        category: "fault",
        passed:
          compactRes.ok &&
          Boolean(compactJson.ok) &&
          Number(compactJson.prunedOps ?? 0) > 100 &&
          postCompactState.opLogCount === 0,
        weight: 3,
        durationMs: Date.now() - tCompact,
        detail: `compact=${JSON.stringify(compactJson)} remainingOps=${postCompactState.opLogCount}`,
      });

      const tSearch = Date.now();
      const searchRes = await fetch(
        `${ctx.baseUrl}/v1/search?q=Hibernation`,
      );
      const searchJson = (await searchRes.json().catch(() => ({}))) as {
        matches?: Array<{ doc_id: string }>;
      };
      const found = (searchJson.matches ?? []).some((m) => m.doc_id === docId);

      checks.push({
        id: "func-d1-fts5",
        name: "D1 FTS5 full-text search finds compacted collaborative document",
        category: "functional",
        passed: searchRes.ok && found,
        weight: 2,
        durationMs: Date.now() - tSearch,
        detail: `matches=${JSON.stringify(searchJson.matches ?? [])}`,
      });

      return {
        checks,
        latency,
        workloadOps: 150,
        estimatedDoRequests: 160,
        estimatedR2ClassAOps: 1,
        estimatedR2ClassBOps: 1,
        estimatedD1Queries: 3,
        estimatedD1RowsRead: 5,
        estimatedD1RowsWritten: 2,
      };
    } finally {
      s1.close();
      s2.close();
      s3.close();
    }
  },
};

export default collabCrdtEngineTask;
