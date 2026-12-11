import { handle } from "./http.ts";
import type { Account } from "./account.ts";

export { Account } from "./account.ts";
// The old single object keeps its name: its data is what each account's object is filled from.
export { Ledger } from "./ledger.ts";

interface Exports {
  Account: DurableObjectNamespace<Account>;
}

export default {
  async fetch(request: Request, _env: unknown, ctx: ExecutionContext): Promise<Response> {
    const exports = (ctx as unknown as { exports: Exports }).exports;
    // The HTTP layer has lower-cased the id by the time it asks for a store.
    const account = (id: string) => exports.Account.get(exports.Account.idFromName(id));
    return handle(request, {
      post: (id, entryId, amount) => account(id).post(id, entryId, amount),
      account: (id) => account(id).account(id),
      entries: (id, after, limit) => account(id).entries(id, after, limit),
    });
  },
} satisfies ExportedHandler;
