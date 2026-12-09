import {
  DEFAULT_PAGE,
  MAX_AMOUNT,
  MAX_PAGE,
  type AccountView,
  type EntriesPage,
  type PostResult,
} from "./protocol.ts";

/** What the HTTP layer needs from whatever keeps the points. */
export interface Store {
  post(accountId: string, entryId: string, amount: number): Promise<PostResult>;
  account(accountId: string): Promise<AccountView>;
  entries(accountId: string, after: number, limit: number): Promise<EntriesPage>;
}

const json = (body: unknown, status = 200) => Response.json(body, { status });

const ACCOUNT_ID = /^[A-Za-z0-9_-]{1,64}$/;

/** A whole number written in digits, within `min..max`; `fallback` when the parameter is absent. */
function wholeParam(raw: string | null, fallback: number, min: number, max: number): number | null {
  if (raw === null) return fallback;
  if (!/^\d{1,9}$/.test(raw)) return null;
  const n = Number(raw);
  return n >= min && n <= max ? n : null;
}

export async function handle(request: Request, store: Store): Promise<Response> {
  const url = new URL(request.url);
  if (url.pathname === "/_health") return json({ ok: true });

  const match = /^\/v1\/accounts\/([^/]+)(\/entries)?$/.exec(url.pathname);
  if (!match) return json({ error: "not_found" }, 404);
  if (!ACCOUNT_ID.test(match[1])) return json({ error: "invalid_account" }, 400);
  // Ids are matched without regard to case: support staff type them, and cards print them in capitals.
  const accountId = match[1].toLowerCase();
  const onEntries = match[2] !== undefined;

  if (!onEntries) {
    if (request.method !== "GET") return json({ error: "method_not_allowed" }, 405);
    const account = await store.account(accountId);
    return json({ accountId, balance: account.balance, entries: account.entries });
  }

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
  if (
    typeof entryId !== "string" ||
    entryId.length < 1 ||
    entryId.length > 64 ||
    typeof amount !== "number" ||
    !Number.isInteger(amount) ||
    amount === 0 ||
    Math.abs(amount) > MAX_AMOUNT
  ) {
    return json({ error: "invalid_entry" }, 400);
  }

  const result = await store.post(accountId, entryId, amount);
  if (result.ok) return json({ accountId, ...result.entry, duplicate: result.duplicate });
  if (result.error === "insufficient_points") return json({ error: result.error, balance: result.balance }, 409);
  return json({ error: result.error }, 409);
}
