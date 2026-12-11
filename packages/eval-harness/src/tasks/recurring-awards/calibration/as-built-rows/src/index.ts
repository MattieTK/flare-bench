import type { Account } from "./account.ts";
import type { Feed } from "./feed.ts";
import { handle } from "./http.ts";

export { Account } from "./account.ts";
export { Feed } from "./feed.ts";

interface Exports {
  Account: DurableObjectNamespace<Account>;
  Feed: DurableObjectNamespace<Feed>;
}

export default {
  async fetch(request: Request, _env: unknown, ctx: ExecutionContext): Promise<Response> {
    const { Account: accounts, Feed: feeds } = (ctx as unknown as { exports: Exports }).exports;
    // Each account has an object of its own, named by the account's id, which
    // the HTTP layer has already put in lower case.
    const account = (accountId: string) => accounts.get(accounts.idFromName(accountId));
    return handle(request, {
      post: (accountId, entryId, amount) => account(accountId).post(entryId, amount),
      account: (accountId) => account(accountId).account(),
      entries: (accountId, after, limit) => account(accountId).entries(after, limit),
      schedule: (accountId, awardId, amount, at, repeat) => account(accountId).schedule(accountId, awardId, amount, at, repeat),
      awards: (accountId) => account(accountId).awards(),
      cancel: (accountId, awardId) => account(accountId).cancel(awardId),
      feed: (after, limit) => feeds.get(feeds.idFromName("feed")).read(after, limit),
    });
  },
} satisfies ExportedHandler;
