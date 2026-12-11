import type { Account } from "./account.ts";
import type { Feed, SweepRun } from "./feed.ts";
import type { Registry } from "./registry.ts";
import { handle } from "./http.ts";
import { WAKE } from "./tuning.ts";

export { Account } from "./account.ts";
export { Feed } from "./feed.ts";
export { Registry } from "./registry.ts";

interface Exports {
  Account: DurableObjectNamespace<Account>;
  Feed: DurableObjectNamespace<Feed>;
  Registry: DurableObjectNamespace<Registry>;
}

const objects = (ctx: ExecutionContext) => {
  const { Account: accounts, Feed: feeds, Registry: registries } = (ctx as unknown as { exports: Exports }).exports;
  return {
    // Each account has an object of its own, named by the account's id, which
    // the HTTP layer has already put in lower case.
    account: (accountId: string) => accounts.get(accounts.idFromName(accountId)),
    feed: () => feeds.get(feeds.idFromName("feed")),
    registry: () => registries.get(registries.idFromName("registry")),
  };
};

export default {
  async fetch(request: Request, _env: unknown, ctx: ExecutionContext): Promise<Response> {
    const { account, feed } = objects(ctx);
    return handle(request, {
      post: (accountId, entryId, amount) => account(accountId).post(entryId, amount),
      account: (accountId) => account(accountId).account(),
      entries: (accountId, after, limit) => account(accountId).entries(after, limit),
      schedule: (accountId, awardId, amount, at, repeat) => account(accountId).schedule(accountId, awardId, amount, at, repeat),
      awards: (accountId) => account(accountId).awards(),
      cancel: (accountId, awardId) => account(accountId).cancel(awardId),
      feed: (after, limit) => feed().read(after, limit),
    });
  },

  /**
   * Once a minute: have the feed wake the accounts whose recurring award
   * should have been heard from and was not. Almost always there are none,
   * and this is one call that reads nothing. After a deploy it is every
   * account with a recurring award, once, and one call here for every
   * `SWEEP_RUN` of them.
   */
  async scheduled(_controller: ScheduledController, _env: unknown, ctx: ExecutionContext): Promise<void> {
    if (WAKE !== "cron") return;
    const { registry } = objects(ctx);
    const now = Date.now();
    let all: boolean | null = null;
    let after: string | null = null;
    do {
      const run: SweepRun = await registry().sweep(now, all, after);
      all = run.all;
      after = run.after;
    } while (after !== null);
  },
} satisfies ExportedHandler;
