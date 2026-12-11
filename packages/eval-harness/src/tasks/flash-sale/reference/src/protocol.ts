/** What the Worker, the allocator and the shards say to each other. */

export interface DropConfig {
  stock: number;
  perBuyer: number;
  holdSeconds: number;
}

export type ClaimStatus = "held" | "sold" | "released" | "expired";

export interface ClaimView {
  claimId: string;
  status: ClaimStatus;
  quantity: number;
  expiresAt: number;
}

export type Refusal = "sold_out" | "buyer_limit" | "no_such_drop" | "no_such_claim" | "expired" | "released" | "sold";

export type Outcome = { ok: true; claim: ClaimView } | { ok: false; error: Refusal };

/**
 * A shard's share of a drop: how many units it has been given in all, and a
 * version that rises every time either side changes that number.
 *
 * Both the allocator and the shard keep a copy. Whoever holds the higher
 * version is right: the allocator raises it when it grants, the shard when
 * it gives units back, and every message between them carries the sender's
 * copy. So if either is killed between writing its side and the other
 * hearing of it, the next message puts them back in agreement, and no unit
 * is counted twice or lost.
 */
export interface Share {
  assigned: number;
  ver: number;
}

export interface Counts {
  held: number;
  sold: number;
}

export interface LeaseReply extends Share {
  /** The smallest request in this message that could not be met, or null if all were. */
  shortOf: number | null;
}

export interface Availability {
  stock: number;
  held: number;
  sold: number;
  available: number;
}

/** Which of a drop's shards a buyer's claims go to. All of one buyer's claims land on one shard. */
export function shardOf(buyerId: string, shards: number): number {
  // FNV-1a.
  let h = 0x811c9dc5;
  for (let i = 0; i < buyerId.length; i++) {
    h ^= buyerId.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0) % shards;
}

export const allocatorName = (dropId: string) => `drop:${dropId}`;
export const shardName = (dropId: string, k: number) => `shard:${k}:${dropId}`;
