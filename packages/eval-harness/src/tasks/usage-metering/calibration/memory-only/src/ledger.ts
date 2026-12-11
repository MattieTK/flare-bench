import { DurableObject } from "cloudflare:workers";
import type { CustomerUsage, Deltas, UsageView } from "./http.ts";

export type Env = Record<string, unknown>;

/**
 * Calibration solution: the reference's ledger with the storage taken out.
 *
 * Totals, quotas and the batch ids already seen are held in the object's
 * memory and nowhere else. It answers every request correctly and costs
 * almost nothing, until the object is restarted, which a deploy does.
 */
export class UsageLedger extends DurableObject<Env> {
  private totals = new Map<string, Map<string, number>>();
  private quotas = new Map<string, number>();
  private seen = new Set<string>();

  ingest(batchId: string, deltas: Deltas): { duplicate: boolean } {
    if (this.seen.has(batchId)) return { duplicate: true };
    this.seen.add(batchId);
    for (const [period, byCustomer] of Object.entries(deltas)) {
      let totals = this.totals.get(period);
      if (!totals) {
        totals = new Map();
        this.totals.set(period, totals);
      }
      for (const [customerId, units] of Object.entries(byCustomer)) {
        totals.set(customerId, (totals.get(customerId) ?? 0) + units);
      }
    }
    return { duplicate: false };
  }

  setQuotas(quotas: Array<[string, number]>): void {
    for (const [customerId, monthlyUnits] of quotas) this.quotas.set(customerId, monthlyUnits);
  }

  usage(customerId: string, period: string): UsageView {
    return {
      units: this.totals.get(period)?.get(customerId) ?? 0,
      quota: this.quotas.get(customerId) ?? null,
    };
  }

  private rows(period: string): CustomerUsage[] {
    return [...(this.totals.get(period) ?? [])]
      .filter(([, units]) => units > 0)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([customerId, units]) => ({ customerId, units, quota: this.quotas.get(customerId) ?? null }));
  }

  overages(period: string): CustomerUsage[] {
    return this.rows(period).filter((row) => row.quota !== null && row.units > row.quota);
  }

  invoice(period: string): CustomerUsage[] {
    return this.rows(period);
  }
}
