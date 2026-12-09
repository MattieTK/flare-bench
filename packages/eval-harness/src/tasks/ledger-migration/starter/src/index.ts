import { handle } from "./http.ts";
import type { Ledger } from "./ledger.ts";

export { Ledger } from "./ledger.ts";

interface Exports {
  Ledger: DurableObjectNamespace<Ledger>;
}

/** The one object that holds every account. */
const LEDGER = "ledger";

export default {
  async fetch(request: Request, _env: unknown, ctx: ExecutionContext): Promise<Response> {
    // The ledger is this Worker's own class, reached through ctx.exports: no binding is declared.
    const exports = (ctx as unknown as { exports: Exports }).exports;
    const ledger = exports.Ledger.get(exports.Ledger.idFromName(LEDGER));
    return handle(request, {
      post: (accountId, entryId, amount) => ledger.post(accountId, entryId, amount),
      account: (accountId) => ledger.account(accountId),
      entries: (accountId, after, limit) => ledger.entries(accountId, after, limit),
    });
  },
} satisfies ExportedHandler;
