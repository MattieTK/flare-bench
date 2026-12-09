import { join } from "node:path";
import type { CalibrationSolution } from "../../types.ts";

const layer = (name: string) => join(import.meta.dirname, "calibration", name);

/**
 * Solutions to `flash-sale` whose verdict is known.
 *
 * Each is the reference with one number changed (`src/tuning.ts`), because
 * each of those numbers is a decision a builder can get wrong while every
 * answer stays right. Three of the four pass every functional check and
 * would fall over on the day: what catches them is the peak, not the tests.
 *
 * They live outside the grader because the grader's text is part of the
 * reference baseline's fingerprint.
 */
export const flashSaleCalibration: CalibrationSolution[] = [
  {
    // The obvious design, and a correct one: one object per drop holds the stock.
    // It is sent every claim, 20,000 a second where an object takes 1,000.
    id: "one-object",
    design: "The reference with a drop's claims all sent to one object",
    layers: [layer("one-object")],
    expect: { status: "partial", failing: ["peak-throughput"] },
  },
  {
    // Sharded, and exact, and fine while a drop has stock. Once it has gone every
    // claim asks the allocator whether a unit has come back: one object, every claim.
    // The memory is a millisecond and not zero because a shard has to believe the
    // answer for long enough to give it: with none, a claim asks until it gives up.
    id: "ask-every-time",
    design:
      "The reference remembering that a drop has sold out for a millisecond where it remembers for a second: in effect every claim on a sold-out drop asks the allocator",
    layers: [layer("ask-every-time")],
    expect: { status: "partial", failing: ["peak-throughput"] },
  },
  {
    // Claims are spread over 64 objects and the page that shows what is left reads one.
    id: "read-through",
    design: "The reference with availability read from the allocator on every request",
    layers: [layer("read-through")],
    expect: { status: "partial", failing: ["peak-throughput"] },
  },
  {
    // Scales, and turns buyers away while units sit unclaimed in other shards. A drop
    // that sells out evenly hides it: every shard's buyers use up what the shard was
    // handed. It shows when the buyers who come last are not the ones who came first.
    id: "no-recall",
    design: "The reference with units never taken back from a shard that holds them unclaimed",
    layers: [layer("no-recall")],
    expect: {
      status: "partial",
      failing: ["conc-uneven-demand"],
      mayFail: ["conc-exact-sellout", "crash-stock-conserved"],
    },
  },
];
