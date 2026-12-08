import {
  DurableObject,
  WorkflowEntrypoint,
  type WorkflowEvent,
  type WorkflowStep,
} from "cloudflare:workers";

export interface Env {
  INGEST_DEDUPE_DO: DurableObjectNamespace<BatchDedupeDO>;
  CATALOG_DB: D1Database;
  LAKE_R2: R2Bucket;
  ETL_QUEUE: Queue;
  ETL_WORKFLOW: Workflow;
}

export class BatchDedupeDO extends DurableObject<Env> {
  async fetch(): Promise<Response> {
    return Response.json({ error: "Not implemented" }, { status: 501 });
  }
}

export class EtlPipelineWorkflow extends WorkflowEntrypoint<Env> {
  async run(_event: WorkflowEvent<unknown>, _step: WorkflowStep): Promise<void> {}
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
