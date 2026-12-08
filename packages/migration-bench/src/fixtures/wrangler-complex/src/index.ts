import {
  DurableObject,
  WorkflowEntrypoint,
  type WorkflowEvent,
  type WorkflowStep,
} from "cloudflare:workers";

export interface Env {
  APP_MODE: string;
  APP_DB: D1Database;
  APP_BUCKET: R2Bucket;
  APP_KV: KVNamespace;
  STATE_DO: DurableObjectNamespace<StateDO>;
  EVENTS_QUEUE: Queue;
  SAMPLE_WORKFLOW: Workflow;
}

export class StateDO extends DurableObject<Env> {
  async fetch(): Promise<Response> {
    return Response.json({ ok: true, source: "StateDO" });
  }
}

export class SampleWorkflow extends WorkflowEntrypoint<Env> {
  async run(_event: WorkflowEvent<unknown>, step: WorkflowStep): Promise<void> {
    await step.do("noop", async () => ({ ok: true }));
  }
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === "/_health") {
      return Response.json({ ok: true, mode: env.APP_MODE });
    }
    return new Response(
      `<!doctype html><html><body><h1>wrangler-complex ok (${env.APP_MODE})</h1></body></html>`,
      { headers: { "Content-Type": "text/html; charset=utf-8" } },
    );
  },
  async queue(batch: MessageBatch): Promise<void> {
    batch.ackAll();
  },
  async scheduled(): Promise<void> {
    // periodic cron trigger
  },
} satisfies ExportedHandler<Env>;
