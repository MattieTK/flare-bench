import { DurableObject } from "cloudflare:workers";
import type { DropShard } from "./shard.ts";
import { shardName, type Availability, type Counts, type DropConfig, type LeaseReply, type Share } from "./protocol.ts";
import { LEASE_MAX, RECALL, SHARDS } from "./tuning.ts";

export type Env = Record<string, unknown>;

/**
 * One per drop: the only place that knows how many units nobody has yet.
 *
 * It does not see claims. Shards take units from it in leases and sell them
 * on their own, so at 20,000 claims a second it is asked a few dozen times
 * a second while there is plenty, and once a second by each shard after
 * there is none.
 *
 * What it stores is one row per shard: the units that shard has been given
 * and the version of that number (see `Share`). Units nobody has are the
 * stock less the sum, so a grant is one row written.
 */
export class DropAllocator extends DurableObject<Env> {
  private config: DropConfig | null = null;
  private dropId = "";
  private shares: Share[] = Array.from({ length: SHARDS }, () => ({ assigned: 0, ver: 0 }));
  private unleased = 0;
  /** True when a shard may be holding units it was given ahead of need. */
  private idleOut = false;
  /** What each shard last said it holds and has sold. Not stored: asked for again after a restart. */
  private counts: Array<Counts | null> = Array.from({ length: SHARDS }, () => null);
  /** Grants and returns happen one at a time, whatever they wait for. */
  private last: Promise<unknown> = Promise.resolve();

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.blockConcurrencyWhile(async () => this.load());
  }

  private get sql(): SqlStorage {
    return this.ctx.storage.sql;
  }

  private load(): void {
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS drop_config (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        drop_id TEXT NOT NULL,
        stock INTEGER NOT NULL,
        per_buyer INTEGER NOT NULL,
        hold_seconds INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS shares (
        k INTEGER PRIMARY KEY,
        assigned INTEGER NOT NULL,
        ver INTEGER NOT NULL
      );
    `);
    const row = this.sql.exec("SELECT drop_id, stock, per_buyer, hold_seconds FROM drop_config WHERE id = 1").toArray()[0];
    if (!row) return;
    this.dropId = row.drop_id as string;
    this.config = {
      stock: row.stock as number,
      perBuyer: row.per_buyer as number,
      holdSeconds: row.hold_seconds as number,
    };
    let leased = 0;
    for (const r of this.sql.exec("SELECT k, assigned, ver FROM shares")) {
      this.shares[r.k as number] = { assigned: r.assigned as number, ver: r.ver as number };
      leased += r.assigned as number;
    }
    this.unleased = this.config.stock - leased;
    // Whether any of it is unclaimed is not stored. Assume so: the cost is one round of asking.
    this.idleOut = leased > 0;
  }

  private serial<T>(work: () => Promise<T>): Promise<T> {
    const run = this.last.then(work, work);
    this.last = run.catch(() => undefined);
    return run;
  }

  private shard(k: number): DurableObjectStub<DropShard> {
    const namespace = (this.ctx as unknown as { exports: { DropShard: DurableObjectNamespace<DropShard> } }).exports
      .DropShard;
    return namespace.get(namespace.idFromName(shardName(this.dropId, k)));
  }

  /** Takes a shard's word for its share when its copy is the newer one. */
  private reconcile(k: number, share: Share): void {
    const mine = this.shares[k];
    if (share.ver <= mine.ver) return;
    this.unleased += mine.assigned - share.assigned;
    this.shares[k] = { assigned: share.assigned, ver: share.ver };
    this.save(k);
  }

  private save(k: number): void {
    const s = this.shares[k];
    this.sql.exec("INSERT OR REPLACE INTO shares (k, assigned, ver) VALUES (?, ?, ?)", k, s.assigned, s.ver);
  }

  async create(dropId: string, config: DropConfig): Promise<"created" | "same" | "different"> {
    if (this.config) {
      const c = this.config;
      return c.stock === config.stock && c.perBuyer === config.perBuyer && c.holdSeconds === config.holdSeconds
        ? "same"
        : "different";
    }
    this.sql.exec(
      "INSERT INTO drop_config (id, drop_id, stock, per_buyer, hold_seconds) VALUES (1, ?, ?, ?, ?)",
      dropId,
      config.stock,
      config.perBuyer,
      config.holdSeconds,
    );
    this.dropId = dropId;
    this.config = config;
    this.unleased = config.stock;
    return "created";
  }

  async describe(): Promise<DropConfig | null> {
    return this.config;
  }

  /**
   * A shard asks for units for the claims it has waiting, one figure per
   * claim. It has already put back anything it held unclaimed (`share` says
   * so), so everything free is here or with another shard.
   *
   * Each claim is met in full or not at all. If one cannot be met and other
   * shards may hold units ahead of need, they are asked for them first, once:
   * a drop has not sold out while a shard sits on a unit nobody claimed.
   * When every claim is met and there is plenty left, the shard gets some
   * extra so that it need not come back for a while.
   */
  lease(k: number, wants: number[], share: Share, counts: Counts): Promise<LeaseReply | null> {
    return this.serial(async () => {
      if (!this.config) return null;
      this.reconcile(k, share);
      this.counts[k] = counts;

      const met = (): { granted: number; shortOf: number | null } => {
        let granted = 0;
        let shortOf: number | null = null;
        for (const want of wants) {
          if (this.unleased - granted >= want) granted += want;
          else if (shortOf === null || want < shortOf) shortOf = want;
        }
        return { granted, shortOf };
      };
      let result = met();
      if (result.shortOf !== null && RECALL && this.idleOut) {
        await this.recall(k);
        result = met();
      }

      let granted = result.granted;
      if (wants.length > 0 && result.shortOf === null) {
        const extra = Math.min(LEASE_MAX, Math.floor((this.unleased - granted) / (2 * SHARDS)));
        if (extra > 0) {
          granted += extra;
          this.idleOut = true;
        }
      }
      if (granted > 0) {
        const mine = this.shares[k];
        this.shares[k] = { assigned: mine.assigned + granted, ver: mine.ver + 1 };
        this.unleased -= granted;
        this.save(k);
      }
      return { ...this.shares[k], shortOf: result.shortOf };
    });
  }

  /** Asks every other shard that has been given units for the ones nobody claimed. */
  private async recall(except: number): Promise<void> {
    const asked: number[] = [];
    for (let k = 0; k < SHARDS; k++) if (k !== except && this.shares[k].assigned > 0) asked.push(k);
    const replies = await Promise.all(
      asked.map((k) =>
        this.shard(k)
          .surrender(this.dropId, k, this.shares[k])
          .catch(() => null),
      ),
    );
    replies.forEach((reply, i) => {
      if (!reply) return;
      this.reconcile(asked[i], reply.share);
      this.counts[asked[i]] = reply.counts;
    });
    // Unless a shard could not be reached: then it may still hold some.
    this.idleOut = replies.some((r) => r === null);
  }

  /** A shard gives back units that were released or whose hold expired, and says what it now holds. */
  giveBack(k: number, share: Share, counts: Counts): Promise<void> {
    return this.serial(async () => {
      this.reconcile(k, share);
      this.counts[k] = counts;
    });
  }

  /**
   * Availability, from what the shards last reported. A shard reports within
   * half a second of a change. After a restart the reports are gone, so the
   * shards that have units are asked once.
   */
  async availability(): Promise<Availability | null> {
    if (!this.config) return null;
    const missing: number[] = [];
    for (let k = 0; k < SHARDS; k++) if (this.counts[k] === null && this.shares[k].assigned > 0) missing.push(k);
    if (missing.length > 0) {
      const replies = await Promise.all(
        missing.map((k) =>
          this.shard(k)
            .counts()
            .catch(() => null),
        ),
      );
      // A report that arrived meanwhile is newer than the answer to the question.
      replies.forEach((reply, i) => {
        if (reply && this.counts[missing[i]] === null) this.counts[missing[i]] = reply;
      });
    }
    let held = 0;
    let sold = 0;
    for (const c of this.counts) {
      if (!c) continue;
      held += c.held;
      sold += c.sold;
    }
    const stock = this.config.stock;
    return { stock, held, sold, available: Math.max(0, stock - held - sold) };
  }
}
