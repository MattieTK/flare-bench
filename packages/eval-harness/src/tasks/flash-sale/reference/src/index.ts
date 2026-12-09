import type { DropAllocator, Env } from "./allocator.ts";
import { handle } from "./http.ts";
import { allocatorName, shardName, shardOf, type Availability } from "./protocol.ts";
import type { DropShard } from "./shard.ts";
import { AVAILABILITY_MEMORY_MS, SHARDS } from "./tuning.ts";

export { DropAllocator } from "./allocator.ts";
export { DropShard } from "./shard.ts";

interface Exports {
  DropAllocator: DurableObjectNamespace<DropAllocator>;
  DropShard: DurableObjectNamespace<DropShard>;
}

/**
 * What this isolate last read of each drop's availability. The page that
 * shows it is loaded 5,000 times a second for the one drop everybody wants;
 * the allocator is asked once a second per isolate, whatever the traffic.
 */
const availability = new Map<string, { at: number; value: Availability }>();

export default {
  async fetch(request: Request, _env: Env, ctx: ExecutionContext): Promise<Response> {
    // The objects are this Worker's own classes, reached through ctx.exports: no binding is declared.
    const exports = (ctx as unknown as { exports: Exports }).exports;
    const allocator = (dropId: string) => exports.DropAllocator.get(exports.DropAllocator.idFromName(allocatorName(dropId)));
    // All of a buyer's claims on a drop go to one shard, so their limit is that shard's to enforce.
    const shard = (dropId: string, buyerId: string) => {
      const k = shardOf(buyerId, SHARDS);
      return { k, stub: exports.DropShard.get(exports.DropShard.idFromName(shardName(dropId, k))) };
    };

    return handle(request, {
      async create(dropId, config) {
        const result = await allocator(dropId).create(dropId, config);
        availability.delete(dropId);
        return result;
      },
      async availability(dropId) {
        const now = Date.now();
        const known = availability.get(dropId);
        if (known && now - known.at < AVAILABILITY_MEMORY_MS) return known.value;
        const value = await allocator(dropId).availability();
        if (value) {
          availability.set(dropId, { at: now, value });
          if (availability.size > 1000) availability.delete(availability.keys().next().value as string);
        }
        return value;
      },
      claim(dropId, claimId, buyerId, quantity) {
        const { k, stub } = shard(dropId, buyerId);
        return stub.claim(dropId, k, claimId, buyerId, quantity);
      },
      confirm: (dropId, claimId, buyerId) => shard(dropId, buyerId).stub.confirm(claimId, buyerId),
      release: (dropId, claimId, buyerId) => shard(dropId, buyerId).stub.release(claimId, buyerId),
    });
  },
} satisfies ExportedHandler<Env>;
