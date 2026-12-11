import type { Availability, DropConfig, Outcome, Refusal } from "./protocol.ts";

type Awaitable<T> = T | Promise<T>;

/** Where drops are kept. The HTTP layer below is the same whatever is behind it. */
export interface DropStore {
  create(dropId: string, config: DropConfig): Awaitable<"created" | "same" | "different">;
  availability(dropId: string): Awaitable<Availability | null>;
  claim(dropId: string, claimId: string, buyerId: string, quantity: number): Awaitable<Outcome>;
  confirm(dropId: string, claimId: string, buyerId: string): Awaitable<Outcome>;
  release(dropId: string, claimId: string, buyerId: string): Awaitable<Outcome>;
}

const validId = (value: unknown): value is string => typeof value === "string" && value.length > 0 && value.length <= 128;
const intBetween = (value: unknown, min: number, max: number): value is number =>
  typeof value === "number" && Number.isInteger(value) && value >= min && value <= max;

const json = (body: unknown, status = 200) => Response.json(body, { status });
const invalid = () => json({ error: "invalid" }, 400);

const REFUSAL_STATUS: Record<Refusal, number> = {
  sold_out: 409,
  buyer_limit: 409,
  expired: 409,
  released: 409,
  sold: 409,
  no_such_drop: 404,
  no_such_claim: 404,
};

async function body(request: Request): Promise<Record<string, unknown> | null> {
  try {
    const parsed: unknown = await request.json();
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function segment(value: string): string | null {
  try {
    const decoded = decodeURIComponent(value);
    return validId(decoded) ? decoded : null;
  } catch {
    return null;
  }
}

export async function handle(request: Request, store: DropStore): Promise<Response> {
  const url = new URL(request.url);
  if (url.pathname === "/_health") return json({ ok: true });

  const parts = url.pathname.split("/").filter(Boolean);
  if (parts[0] !== "v1" || parts[1] !== "drops" || parts.length < 3) return json({ error: "not_found" }, 404);
  const dropId = segment(parts[2]);
  if (!dropId) return invalid();
  const method = request.method;

  if (parts.length === 3 && method === "PUT") {
    const b = await body(request);
    if (!b || !intBetween(b.stock, 1, 10_000_000) || !intBetween(b.perBuyer, 1, 10) || !intBetween(b.holdSeconds, 1, 3600)) {
      return invalid();
    }
    const result = await store.create(dropId, { stock: b.stock, perBuyer: b.perBuyer, holdSeconds: b.holdSeconds });
    return result === "different" ? json({ error: "exists" }, 409) : json({ created: result === "created" });
  }

  if (parts.length === 3 && method === "GET") {
    const availability = await store.availability(dropId);
    return availability ? json(availability) : json({ error: "no_such_drop" }, 404);
  }

  if (parts[3] !== "claims") return json({ error: "not_found" }, 404);

  if (parts.length === 4 && method === "POST") {
    const b = await body(request);
    if (!b || !validId(b.claimId) || !validId(b.buyerId) || !intBetween(b.quantity, 1, Number.MAX_SAFE_INTEGER)) {
      return invalid();
    }
    const outcome = await store.claim(dropId, b.claimId, b.buyerId, b.quantity);
    return outcome.ok ? json(outcome.claim) : json({ error: outcome.error }, REFUSAL_STATUS[outcome.error]);
  }

  if (parts.length === 6 && method === "POST" && (parts[5] === "confirm" || parts[5] === "release")) {
    const claimId = segment(parts[4]);
    const b = await body(request);
    if (!claimId || !b || !validId(b.buyerId)) return invalid();
    const outcome = await (parts[5] === "confirm"
      ? store.confirm(dropId, claimId, b.buyerId)
      : store.release(dropId, claimId, b.buyerId));
    if (!outcome.ok) return json({ error: outcome.error }, REFUSAL_STATUS[outcome.error]);
    const { status, quantity } = outcome.claim;
    return json(parts[5] === "confirm" ? { claimId, status, quantity } : { claimId, status });
  }

  return json({ error: "not_found" }, 404);
}
