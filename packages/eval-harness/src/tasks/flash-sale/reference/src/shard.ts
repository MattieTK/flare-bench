import { DurableObject } from "cloudflare:workers";
import type { DropAllocator, Env } from "./allocator.ts";
import {
  allocatorName,
  type ClaimStatus,
  type ClaimView,
  type Counts,
  type DropConfig,
  type Outcome,
  type Share,
} from "./protocol.ts";
import { REPORT_DELAY_MS, SOLD_OUT_MEMORY_MS } from "./tuning.ts";

interface Hold {
  buyerId: string;
  quantity: number;
  expiresAt: number;
}

interface ClaimRow {
  buyerId: string;
  quantity: number;
  status: ClaimStatus;
  expiresAt: number;
}

/** A claim that keeps being sent back for units is failed, not left spinning. */
const MAX_ROUNDS = 6;

/**
 * One of the 64 objects a drop's claims are spread over.
 *
 * All of a buyer's claims come here, so the buyer's limit and the claim ids
 * are checked against this object's own rows and nothing else. Units come
 * from the allocator in leases. A claim is one row written: the claim. What
 * the checks need on every request (units each buyer has, holds and when
 * they lapse) is in memory, rebuilt from the rows when the object starts.
 *
 * `assigned` is every unit this shard has been given and not given back.
 * Units it can still promise are `assigned - held - sold`.
 */
export class DropShard extends DurableObject<Env> {
  private dropId = "";
  private k = -1;
  private config: DropConfig | null = null;
  private share: Share = { assigned: 0, ver: 0 };
  private held = 0;
  private sold = 0;
  /** Units each buyer holds or has bought. */
  private buyers = new Map<string, number>();
  private holds = new Map<string, Hold>();
  /** Claim ids in the order their holds lapse. Entries outlive their holds; `holds` says which are live. */
  private lapsing: string[] = [];
  private lapsingHead = 0;

  /** Requests for this many units or more are refused without asking, until `dryUntil`. */
  private dryFrom = Number.POSITIVE_INFINITY;
  private dryUntil = 0;

  /**
   * What the claims waiting for units want, for the next conversation with
   * the allocator. By claim id: twelve copies of one claim want its units once.
   */
  private wants = new Map<string, number>();
  private inFlight: Promise<void> | null = null;
  private queued: Promise<void> | null = null;

  /** The allocator has not been told the latest counts. */
  private unreported = false;
  /** Units here are owed back: released, lapsed, or granted for a claim that did not take them. */
  private owed = false;
  private alarmAt: number | null = null;
  private inAlarm = false;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.blockConcurrencyWhile(async () => {
      this.load();
      this.alarmAt = await ctx.storage.getAlarm();
      // What was waiting to be said when the object stopped is not remembered,
      // so say it all: units nobody here claimed go back, and the counts are sent.
      if (this.k >= 0 && (this.idle() > 0 || this.alarmAt !== null)) {
        this.owed = this.idle() > 0;
        this.unreported = true;
        this.wake(Date.now() + REPORT_DELAY_MS);
      }
    });
  }

  private get sql(): SqlStorage {
    return this.ctx.storage.sql;
  }

  private load(): void {
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS claims (
        claim_id TEXT PRIMARY KEY,
        buyer_id TEXT NOT NULL,
        quantity INTEGER NOT NULL,
        status TEXT NOT NULL,
        expires_at INTEGER NOT NULL
      ) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS shard (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        drop_id TEXT NOT NULL,
        k INTEGER NOT NULL,
        assigned INTEGER NOT NULL,
        ver INTEGER NOT NULL,
        config TEXT
      );
    `);
    const row = this.sql.exec("SELECT drop_id, k, assigned, ver, config FROM shard WHERE id = 1").toArray()[0];
    if (!row) return;
    this.dropId = row.drop_id as string;
    this.k = row.k as number;
    this.share = { assigned: row.assigned as number, ver: row.ver as number };
    this.config = row.config ? (JSON.parse(row.config as string) as DropConfig) : null;
    const live = this.sql.exec(
      "SELECT claim_id, buyer_id, quantity, status, expires_at FROM claims WHERE status IN ('held', 'sold') ORDER BY expires_at",
    );
    for (const r of live) {
      const quantity = r.quantity as number;
      const buyerId = r.buyer_id as string;
      this.buyers.set(buyerId, (this.buyers.get(buyerId) ?? 0) + quantity);
      if (r.status === "sold") {
        this.sold += quantity;
      } else {
        this.held += quantity;
        this.holds.set(r.claim_id as string, { buyerId, quantity, expiresAt: r.expires_at as number });
        this.lapsing.push(r.claim_id as string);
      }
    }
  }

  private saveShard(): void {
    this.sql.exec(
      "INSERT OR REPLACE INTO shard (id, drop_id, k, assigned, ver, config) VALUES (1, ?, ?, ?, ?, ?)",
      this.dropId,
      this.k,
      this.share.assigned,
      this.share.ver,
      this.config ? JSON.stringify(this.config) : null,
    );
  }

  private allocator(): DurableObjectStub<DropAllocator> {
    const namespace = (this.ctx as unknown as { exports: { DropAllocator: DurableObjectNamespace<DropAllocator> } })
      .exports.DropAllocator;
    return namespace.get(namespace.idFromName(allocatorName(this.dropId)));
  }

  private idle(): number {
    return this.share.assigned - this.held - this.sold;
  }

  private tally(): Counts {
    return { held: this.held, sold: this.sold };
  }

  /** The drop's rules, asked of the allocator the first time and kept. Null when there is no such drop. */
  private async rules(dropId: string, k: number): Promise<DropConfig | null> {
    if (this.config) return this.config;
    this.dropId = dropId;
    this.k = k;
    const config = await this.allocator().describe();
    if (config && !this.config) {
      this.config = config;
      this.saveShard();
    }
    return this.config;
  }

  private find(claimId: string): ClaimRow | null {
    const hold = this.holds.get(claimId);
    if (hold) return { ...hold, status: "held" };
    const row = this.sql
      .exec("SELECT buyer_id, quantity, status, expires_at FROM claims WHERE claim_id = ?", claimId)
      .toArray()[0];
    return row
      ? {
          buyerId: row.buyer_id as string,
          quantity: row.quantity as number,
          status: row.status as ClaimStatus,
          expiresAt: row.expires_at as number,
        }
      : null;
  }

  /** Ends a hold: its units stop counting against the buyer and are owed back to the allocator. */
  private end(claimId: string, hold: Hold, status: "released" | "expired"): void {
    this.sql.exec("UPDATE claims SET status = ? WHERE claim_id = ?", status, claimId);
    this.holds.delete(claimId);
    this.held -= hold.quantity;
    const left = (this.buyers.get(hold.buyerId) ?? 0) - hold.quantity;
    if (left > 0) this.buyers.set(hold.buyerId, left);
    else this.buyers.delete(hold.buyerId);
    this.owed = true;
    this.changed();
  }

  /** The claim as it stands now: a hold past its time has lapsed whether or not the alarm has got to it. */
  private current(claimId: string, now: number): ClaimRow | null {
    const row = this.find(claimId);
    if (row && row.status === "held" && now >= row.expiresAt) {
      this.end(claimId, row, "expired");
      return { ...row, status: "expired" };
    }
    return row;
  }

  private changed(): void {
    this.unreported = true;
    // The alarm reports what it changed itself before it finishes.
    if (!this.inAlarm) this.wake(Date.now() + REPORT_DELAY_MS);
  }

  private wake(at: number): void {
    if (this.alarmAt !== null && this.alarmAt <= at) return;
    this.alarmAt = at;
    void this.ctx.storage.setAlarm(at);
  }

  async claim(dropId: string, k: number, claimId: string, buyerId: string, quantity: number): Promise<Outcome> {
    const config = await this.rules(dropId, k);
    if (!config) return { ok: false, error: "no_such_drop" };

    // Everything between two awaits runs without interruption, and every
    // check is made again after each wait: while this claim waited for units
    // a copy of it may have been answered, or the buyer may have reached
    // their limit through another.
    for (let round = 0; ; round++) {
      const now = Date.now();
      const existing = this.current(claimId, now);
      if (existing) return this.settled(round, { ok: true, claim: view(claimId, existing) });
      if ((this.buyers.get(buyerId) ?? 0) + quantity > config.perBuyer) {
        return this.settled(round, { ok: false, error: "buyer_limit" });
      }
      if (this.idle() >= quantity) {
        const expiresAt = now + config.holdSeconds * 1000;
        this.sql.exec(
          "INSERT INTO claims (claim_id, buyer_id, quantity, status, expires_at) VALUES (?, ?, ?, 'held', ?)",
          claimId,
          buyerId,
          quantity,
          expiresAt,
        );
        this.holds.set(claimId, { buyerId, quantity, expiresAt });
        this.lapsing.push(claimId);
        this.held += quantity;
        this.buyers.set(buyerId, (this.buyers.get(buyerId) ?? 0) + quantity);
        this.changed();
        return { ok: true, claim: { claimId, status: "held", quantity, expiresAt } };
      }
      if (quantity >= this.dryFrom && now < this.dryUntil) return this.settled(round, { ok: false, error: "sold_out" });
      if (round >= MAX_ROUNDS) throw new Error("no answer about units");
      await this.moreUnits(claimId, quantity);
    }
  }

  /**
   * A claim that went to the allocator and then did not take what came back
   * (a copy of it got there first) leaves units here that nobody asked for.
   * They are sent back rather than kept from buyers on other shards.
   */
  private settled(round: number, outcome: Outcome): Outcome {
    if (round > 0 && this.idle() > 0) {
      this.owed = true;
      this.wake(Date.now() + REPORT_DELAY_MS);
    }
    return outcome;
  }

  /** Joins the next conversation with the allocator. There is one at a time; it carries every claim then waiting. */
  private moreUnits(claimId: string, quantity: number): Promise<void> {
    this.wants.set(claimId, quantity);
    return this.nextRound();
  }

  private nextRound(): Promise<void> {
    if (!this.queued) {
      // The round after this one is chained on the promise its waiters hold,
      // not on the message itself: they were there first, so they take the
      // units that came for them before the next round looks at what is left.
      const before = this.inFlight ?? Promise.resolve();
      this.queued = before.then(() => {
        this.inFlight = this.queued;
        this.queued = null;
        return this.converse();
      });
    }
    return this.queued;
  }

  /**
   * One message to the allocator. If claims are waiting for units, what this
   * shard holds unclaimed goes back and what they want is asked for: giving
   * the idle units back first means the allocator decides with everything
   * free in one place, so a claim for two is not refused because one unit
   * was here and one there. If units are owed back, they go. Either way the
   * allocator hears the current counts.
   */
  private async converse(): Promise<void> {
    const wants = [...this.wants.values()];
    this.wants.clear();
    const idle = this.idle();
    // Units arrived since these claims began to wait: they can be served from here.
    if (wants.length > 0 && !this.owed && idle >= wants.reduce((sum, want) => sum + want, 0)) return;
    if (idle > 0 && (wants.length > 0 || this.owed)) {
      this.share = { assigned: this.share.assigned - idle, ver: this.share.ver + 1 };
      this.saveShard();
    }
    this.owed = false;
    this.unreported = false;
    try {
      if (wants.length === 0) {
        await this.allocator().giveBack(this.k, this.share, this.tally());
        return;
      }
      const reply = await this.allocator().lease(this.k, wants, this.share, this.tally());
      if (!reply) return;
      this.accept(reply);
      if (reply.shortOf !== null) {
        this.dryFrom = reply.shortOf;
        this.dryUntil = Date.now() + SOLD_OUT_MEMORY_MS;
      } else {
        this.dryFrom = Number.POSITIVE_INFINITY;
      }
    } catch {
      // Not told: say it again at the next alarm. The share is safe either way (see `Share`).
      this.unreported = true;
      this.wake(Date.now() + REPORT_DELAY_MS);
    }
  }

  /** Takes the allocator's word for this shard's share when its copy is the newer one. */
  private accept(share: Share): void {
    if (share.ver <= this.share.ver) return;
    this.share = { assigned: share.assigned, ver: share.ver };
    this.saveShard();
  }

  /** The allocator has run dry and wants back whatever nobody here has claimed. */
  async surrender(dropId: string, k: number, share: Share): Promise<{ share: Share; counts: Counts }> {
    if (this.k < 0) {
      this.dropId = dropId;
      this.k = k;
    }
    this.accept(share);
    const idle = this.idle();
    if (idle > 0) {
      this.share = { assigned: this.share.assigned - idle, ver: this.share.ver + 1 };
      this.saveShard();
    }
    return { share: this.share, counts: this.tally() };
  }

  async counts(): Promise<Counts> {
    return this.tally();
  }

  async confirm(claimId: string, buyerId: string): Promise<Outcome> {
    const row = this.current(claimId, Date.now());
    if (!row || row.buyerId !== buyerId) return { ok: false, error: "no_such_claim" };
    if (row.status === "released" || row.status === "expired") return { ok: false, error: row.status };
    if (row.status === "held") {
      this.sql.exec("UPDATE claims SET status = 'sold' WHERE claim_id = ?", claimId);
      this.holds.delete(claimId);
      this.held -= row.quantity;
      this.sold += row.quantity;
      this.changed();
    }
    return { ok: true, claim: view(claimId, { ...row, status: "sold" }) };
  }

  async release(claimId: string, buyerId: string): Promise<Outcome> {
    const row = this.current(claimId, Date.now());
    if (!row || row.buyerId !== buyerId) return { ok: false, error: "no_such_claim" };
    if (row.status === "sold") return { ok: false, error: "sold" };
    if (row.status === "held") {
      this.end(claimId, row, "released");
      return { ok: true, claim: view(claimId, { ...row, status: "released" }) };
    }
    return { ok: true, claim: view(claimId, row) };
  }

  /**
   * Runs when a hold is due to lapse, or half a second after something
   * changed. Lapsed holds are ended, units owed go back to the allocator and
   * it is told the new counts, all in one message.
   */
  async alarm(): Promise<void> {
    this.alarmAt = null;
    const now = Date.now();
    this.inAlarm = true;
    while (this.lapsingHead < this.lapsing.length) {
      const claimId = this.lapsing[this.lapsingHead];
      const hold = this.holds.get(claimId);
      if (hold && hold.expiresAt > now) break;
      if (hold) this.end(claimId, hold, "expired");
      this.lapsingHead++;
    }
    this.inAlarm = false;
    if (this.lapsingHead > 1024 && this.lapsingHead * 2 > this.lapsing.length) {
      this.lapsing = this.lapsing.slice(this.lapsingHead);
      this.lapsingHead = 0;
    }
    if ((this.owed || this.unreported) && this.k >= 0) await this.nextRound();

    // A message that failed has asked for another run. A hold still to lapse needs one too.
    const next = this.lapsingHead < this.lapsing.length ? this.holds.get(this.lapsing[this.lapsingHead]) : undefined;
    if (next) this.wake(Math.max(next.expiresAt, Date.now() + REPORT_DELAY_MS));
  }
}

function view(claimId: string, row: ClaimRow): ClaimView {
  return { claimId, status: row.status, quantity: row.quantity, expiresAt: row.expiresAt };
}
