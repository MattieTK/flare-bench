import { handle } from "./http.ts";
import type { Env, UsageLedger } from "./ledger.ts";

export { UsageLedger } from "./ledger.ts";

/**
 * The whole ledger is one Durable Object, reached through `ctx.exports`: it
 * is this Worker's own class, so no binding is declared for it.
 */
function ledger(ctx: ExecutionContext): DurableObjectStub<UsageLedger> {
  const namespace = (ctx as unknown as { exports: { UsageLedger: DurableObjectNamespace<UsageLedger> } }).exports
    .UsageLedger;
  return namespace.get(namespace.idFromName("ledger"));
}

export default {
  async fetch(request: Request, _env: Env, ctx: ExecutionContext): Promise<Response> {
    const stub = ledger(ctx);
    return handle(request, {
      // The events were added up in the Worker; the object only needs the sums.
      ingest: (batchId, deltas) => stub.ingest(batchId, deltas),
      setQuotas: (quotas) => stub.setQuotas(quotas),
      usage: (customerId, period) => stub.usage(customerId, period),
      overages: (period) => stub.overages(period),
      invoice: (period) => stub.invoice(period),
    });
  },
} satisfies ExportedHandler<Env>;
