import {
  DEFAULT_FEED_PAGE,
  DEFAULT_PAGE,
  MAX_AMOUNT,
  MAX_AT,
  MAX_FEED_PAGE,
  MAX_EVERY,
  MAX_PAGE,
  MAX_TIMES,
  MIN_EVERY,
  MIN_TIMES,
  type AccountView,
  type AwardView,
  type EntriesPage,
  type FeedPage,
  type PostResult,
  type Repeat,
  type ScheduleResult,
} from "./protocol.ts";

/** What the HTTP layer needs from whatever keeps the points. */
export interface Store {
  post(accountId: string, entryId: string, amount: number): Promise<PostResult>;
  account(accountId: string): Promise<AccountView>;
  entries(accountId: string, after: number, limit: number): Promise<EntriesPage>;
  /** `repeat` is null for an award applied once. */
  schedule(accountId: string, awardId: string, amount: number, at: number, repeat: Repeat | null): Promise<ScheduleResult>;
  awards(accountId: string): Promise<AwardView[]>;
  cancel(accountId: string, awardId: string): Promise<boolean>;
  feed(after: number, limit: number): Promise<FeedPage>;
}

const json = (body: unknown, status = 200) => Response.json(body, { status });

const ID = /^[A-Za-z0-9_-]{1,64}$/;

/** A whole number written in digits, within `min..max`; `fallback` when the parameter is absent. */
function wholeParam(raw: string | null, fallback: number, min: number, max: number): number | null {
  if (raw === null) return fallback;
  if (!/^\d{1,15}$/.test(raw)) return null;
  const n = Number(raw);
  return n >= min && n <= max ? n : null;
}

const isWhole = (value: unknown, min: number, max: number): value is number =>
  typeof value === "number" && Number.isInteger(value) && value >= min && value <= max;

export async function handle(request: Request, store: Store): Promise<Response> {
  const url = new URL(request.url);
  if (url.pathname === "/_health") return json({ ok: true });

  if (url.pathname === "/v1/feed") {
    if (request.method !== "GET") return json({ error: "method_not_allowed" }, 405);
    const after = wholeParam(url.searchParams.get("after"), 0, 0, Number.MAX_SAFE_INTEGER);
    const limit = wholeParam(url.searchParams.get("limit"), DEFAULT_FEED_PAGE, 1, MAX_FEED_PAGE);
    if (after === null || limit === null) return json({ error: "invalid_page" }, 400);
    const page = await store.feed(after, limit);
    return json({ items: page.items, next: page.next });
  }

  const match = /^\/v1\/accounts\/([^/]+)(?:\/(entries|awards)(?:\/([^/]+))?)?$/.exec(url.pathname);
  if (!match) return json({ error: "not_found" }, 404);
  if (!ID.test(match[1])) return json({ error: "invalid_account" }, 400);
  // Ids are matched without regard to case: support staff type them, and cards print them in capitals.
  const accountId = match[1].toLowerCase();
  const [, , collection, item] = match;

  if (collection === undefined) {
    if (request.method !== "GET") return json({ error: "method_not_allowed" }, 405);
    const account = await store.account(accountId);
    return json({ accountId, balance: account.balance, entries: account.entries, pending: account.pending });
  }

  if (collection === "entries") {
    if (item !== undefined) return json({ error: "not_found" }, 404);
    if (request.method === "GET") {
      const after = wholeParam(url.searchParams.get("after"), 0, 0, 999_999_999);
      const limit = wholeParam(url.searchParams.get("limit"), DEFAULT_PAGE, 1, MAX_PAGE);
      if (after === null || limit === null) return json({ error: "invalid_page" }, 400);
      const page = await store.entries(accountId, after, limit);
      return json({ accountId, entries: page.entries, next: page.next });
    }
    if (request.method !== "POST") return json({ error: "method_not_allowed" }, 405);
    const body = (await request.json().catch(() => null)) as { entryId?: unknown; amount?: unknown } | null;
    const entryId = body?.entryId;
    const amount = body?.amount;
    if (typeof entryId !== "string" || !ID.test(entryId) || !isWhole(amount, -MAX_AMOUNT, MAX_AMOUNT) || amount === 0) {
      return json({ error: "invalid_entry" }, 400);
    }
    const result = await store.post(accountId, entryId, amount);
    if (result.ok) return json({ accountId, ...result.entry, duplicate: result.duplicate });
    if (result.error === "insufficient_points") return json({ error: result.error, balance: result.balance }, 409);
    return json({ error: result.error }, 409);
  }

  // Awards.
  if (item !== undefined) {
    if (request.method !== "DELETE") return json({ error: "method_not_allowed" }, 405);
    if (!ID.test(item)) return json({ error: "invalid_award" }, 400);
    const cancelled = await store.cancel(accountId, item);
    return cancelled ? json({ accountId, awardId: item, cancelled: true }) : json({ error: "not_pending" }, 404);
  }
  if (request.method === "GET") {
    return json({ accountId, awards: await store.awards(accountId) });
  }
  if (request.method !== "POST") return json({ error: "method_not_allowed" }, 405);
  const body = (await request.json().catch(() => null)) as
    | { awardId?: unknown; amount?: unknown; at?: unknown; every?: unknown; times?: unknown }
    | null;
  const awardId = body?.awardId;
  const amount = body?.amount;
  const at = body?.at;
  if (typeof awardId !== "string" || !ID.test(awardId) || !isWhole(amount, 1, MAX_AMOUNT) || !isWhole(at, 1, MAX_AT)) {
    return json({ error: "invalid_award" }, 400);
  }
  // every and times come together, making the award recurring, or not at all.
  const every = body?.every;
  const times = body?.times;
  let repeat: Repeat | null = null;
  if (every !== undefined || times !== undefined) {
    if (!isWhole(every, MIN_EVERY, MAX_EVERY) || !isWhole(times, MIN_TIMES, MAX_TIMES)) return json({ error: "invalid_award" }, 400);
    repeat = { every, times };
  }
  const result = await store.schedule(accountId, awardId, amount, at, repeat);
  if (!result.ok) return json({ error: result.error }, 409);
  return json({ accountId, ...result.award, status: result.status, duplicate: result.duplicate });
}
