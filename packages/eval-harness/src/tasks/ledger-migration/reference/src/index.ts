import type { Account } from "./account.ts";
import { handle } from "./http.ts";

export { Account } from "./account.ts";
export { Ledger } from "./ledger.ts";

interface Exports {
  Account: DurableObjectNamespace<Account>;
}

export default {
  async fetch(request: Request, _env: unknown, ctx: ExecutionContext): Promise<Response> {
    // Each account has an object of its own, named by the account's id (which
    // the HTTP layer has already put in lower case), so no object is sent
    // more than its own account's traffic.
    const accounts = (ctx as unknown as { exports: Exports }).exports.Account;
    const account = (accountId: string) => accounts.get(accounts.idFromName(accountId));
    return handle(request, {
      post: (accountId, entryId, amount) => account(accountId).post(accountId, entryId, amount),
      account: (accountId) => account(accountId).account(accountId),
      entries: (accountId, after, limit) => account(accountId).entries(accountId, after, limit),
    });
  },
} satisfies ExportedHandler;
