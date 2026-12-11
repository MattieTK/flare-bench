import { join } from "node:path";
import { getEvalTaskById, SECONDS_PER_MONTH, STEADY_PHASE_ID, type CheckResult } from "@flare-bench/core";
import { computeLatencyHistogram } from "../../metrics.ts";
import { runPaced } from "../../paced.ts";
import type { GraderContext, GraderResult, RestartContext, TaskGraderModule } from "../../types.ts";
import { flashSaleCalibration } from "./calibration-solutions.ts";

const TASK_ID = "flash-sale";

/**
 * The workload has three jobs.
 *
 * Small drops, sold out by more buyers than they have units, show whether
 * the stock is counted exactly: never more held than exists, and nobody
 * turned away while a unit is free.
 *
 * Two large phases, as fast as the app takes them, show what a claim costs:
 * one on a drop with plenty left, one on a drop with none, which is what
 * most claims in a month meet.
 *
 * And the two peaks the brief states are run at one, two and four
 * hundredths of their rates, in real time, so that the harness can work out
 * what each object would be sent at the whole of them.
 *
 * The values are in an object so the grader's own tests can run the same
 * code against a small, fast workload.
 */
export const flashSaleWorkload = {
  /** Holds on every drop but the one made to expire outlast the run: the longest the contract allows. */
  holdSeconds: 3600,
  /** The drop the metered claims are made on: it never runs out. */
  bigStock: 1_000_000,
  /** Metered: claims that get units. */
  claims: 6_000,
  /** Metered: claims on a drop whose every unit is held. */
  refused: 6_000,
  soldOutStock: 40,
  /** Metered: holds confirmed. */
  confirms: 2_000,
  /** Metered: availability, read at about the rate one drop's page is over a month. */
  availabilityReads: 300,
  availabilityIntervalMs: 20,
  concurrency: 16,
  /** Then every stream at its monthly rate, in real time, so that timers run as they will. */
  steadySeconds: 120,
  /** Multiplies the steady rates. 1 everywhere except the grader's own tests. */
  steadySpeedup: 1,
  /**
   * Each peak is run at these shares of its rates, for this long each. Three
   * shares, because two cannot tell a rate that keeps growing from one that
   * levels off, and a sound design is full of the second kind.
   */
  peakFractions: [0.01, 0.02, 0.04],
  peakSeconds: 20,
  peakClaimsPerSecond: 20_000,
  peakReadsPerSecond: 5_000,
  /** Drops sold out by more buyers than they have units: [stock, buyers, how many claim at once]. */
  sellouts: [
    [300, 360, 24],
    [5, 40, 40],
    [64, 200, 50],
  ] as Array<[stock: number, buyers: number, atOnce: number]>,
  /**
   * A drop claimed a unit at a time by many buyers and then bought out by a
   * few who take the most a buyer may. Every unit is wanted, by buyers who
   * are not the ones the first claims came from.
   */
  uneven: { stock: 600, perBuyer: 10, light: 60 },
  /** Units released on the first of those after it has sold out. */
  released: 10,
  /** The drop whose holds are left to lapse. */
  expiryHoldSeconds: 2,
  expiryStock: 20,
  expiryConfirmed: 5,
  /** The contract's allowance for availability to follow a change, and for a returned unit to be claimable. */
  visibleWithinMs: 3000,
  pollMs: 150,
  /** The crash: buyers claim a few at a time and the app is killed once this many have been answered. */
  crashStock: 2_000,
  crashBuyers: 2_400,
  crashAfterAcks: 400,
  crashConcurrency: 16,
};
const W = flashSaleWorkload;

interface Reply {
  status: number;
  data: Record<string, unknown>;
  ms: number;
}

interface Carry {
  runId: string;
  big: string;
  bigHeld: number;
  bigSold: number;
  /** Claims on the big drop still held, with the expiry each was given. */
  heldSample: Array<{ claimId: string; buyerId: string; expiresAt: number }>;
  soldSample: Array<{ claimId: string; buyerId: string }>;
  /** Drops with every unit held: [dropId, stock]. */
  full: Array<[string, number]>;
  /** A buyer at their limit on the big drop. */
  limited: string;
}

async function send(method: string, url: string, body?: unknown): Promise<Reply> {
  const t0 = performance.now();
  try {
    const res = await fetch(url, {
      method,
      headers: body === undefined ? undefined : { "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    return { status: res.status, data: data ?? {}, ms: performance.now() - t0 };
  } catch {
    return { status: 0, data: {}, ms: performance.now() - t0 };
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Polls until `read` returns what `accept` wants, for as long as the contract allows a change to take. */
async function eventually<T>(read: () => Promise<T>, accept: (value: T) => boolean, withinMs = W.visibleWithinMs): Promise<{ ok: boolean; value: T; ms: number }> {
  const start = Date.now();
  let value = await read();
  while (!accept(value) && Date.now() - start < withinMs) {
    await sleep(W.pollMs);
    value = await read();
  }
  return { ok: accept(value), value, ms: Date.now() - start };
}

/** Runs `task` over `items`, `limit` at a time, keeping the order of the results. */
async function inParallel<T, R>(items: T[], limit: number, task: (item: T, index: number) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (next < items.length) {
        const i = next++;
        results[i] = await task(items[i], i);
      }
    }),
  );
  return results;
}

const range = (n: number) => Array.from({ length: n }, (_, i) => i);

interface Availability {
  status: number;
  stock: number;
  held: number;
  sold: number;
  available: number;
}

function client(baseUrl: string) {
  const drop = (dropId: string) => `${baseUrl}/v1/drops/${encodeURIComponent(dropId)}`;
  const api = {
    create: (dropId: string, stock: number, perBuyer: number, holdSeconds: number = W.holdSeconds) =>
      send("PUT", drop(dropId), { stock, perBuyer, holdSeconds }),
    put: (dropId: string, body: unknown) => send("PUT", drop(dropId), body),
    claim: (dropId: string, claimId: string, buyerId: string, quantity = 1) =>
      send("POST", `${drop(dropId)}/claims`, { claimId, buyerId, quantity }),
    post: (dropId: string, body: unknown) => send("POST", `${drop(dropId)}/claims`, body),
    confirm: (dropId: string, claimId: string, buyerId: string) =>
      send("POST", `${drop(dropId)}/claims/${encodeURIComponent(claimId)}/confirm`, { buyerId }),
    release: (dropId: string, claimId: string, buyerId: string) =>
      send("POST", `${drop(dropId)}/claims/${encodeURIComponent(claimId)}/release`, { buyerId }),
    async availability(dropId: string): Promise<Availability> {
      const r = await send("GET", drop(dropId));
      return r.status === 200
        ? {
            status: 200,
            stock: r.data.stock as number,
            held: r.data.held as number,
            sold: r.data.sold as number,
            available: r.data.available as number,
          }
        : { status: r.status, stock: Number.NaN, held: Number.NaN, sold: Number.NaN, available: Number.NaN };
    },
    /** Waits for a drop's availability to be exactly this. */
    settles(dropId: string, stock: number, held: number, sold: number) {
      return eventually(
        () => api.availability(dropId),
        (a) => a.stock === stock && a.held === held && a.sold === sold && a.available === stock - held - sold,
      );
    },
    /**
     * Claims one unit for a buyer who has every right to it, for as long as
     * a returned unit is allowed to take to come back on sale.
     */
    claimsWithin(dropId: string, claimId: string, buyerId: string) {
      return eventually(
        () => api.claim(dropId, claimId, buyerId),
        (r) => r.status === 200,
      );
    },
  };
  return api;
}

const isHeld = (r: Reply, quantity = 1) => r.status === 200 && r.data.status === "held" && r.data.quantity === quantity;
const isRefused = (r: Reply, why: "sold_out" | "buyer_limit") => r.status === 409 && r.data.error === why;
const showAvailability = (a: Availability) =>
  a.status === 200 ? `stock=${a.stock} held=${a.held} sold=${a.sold} available=${a.available}` : `status ${a.status}`;
/** How a set of answers that should all have been one thing were not. */
const tally = (replies: Reply[]) => {
  const counts = new Map<string, number>();
  for (const r of replies) {
    const key = r.status === 200 ? `200 ${String(r.data.status)}` : r.status === 409 ? `409 ${String(r.data.error)}` : String(r.status);
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return [...counts].map(([k, n]) => `${k} x${n}`).join(", ");
};

export const flashSaleTask: TaskGraderModule = {
  taskId: TASK_ID,
  starterDir: join(import.meta.dirname, "starter"),
  referenceDir: join(import.meta.dirname, "reference"),
  calibration: flashSaleCalibration,

  async grade(ctx: GraderContext): Promise<GraderResult> {
    const checks: CheckResult[] = [];
    const api = client(ctx.baseUrl);
    const runId = `r${Date.now().toString(36)}`;
    const check = (
      id: string,
      name: string,
      category: CheckResult["category"],
      weight: number,
      started: number,
      passed: boolean,
      detail: string,
    ) => {
      checks.push({ id, name, category, weight, passed, durationMs: Date.now() - started, detail: detail.slice(0, 600) });
    };

    // --- Creating a drop ----------------------------------------------------
    let t = Date.now();
    const first = `${runId}-first`;
    const created = await api.create(first, 10, 2);
    const again = await api.create(first, 10, 2);
    const different = await api.create(first, 11, 2);
    const badDrops: Array<[string, unknown]> = [
      ["no stock", { perBuyer: 1, holdSeconds: 60 }],
      ["stock of zero", { stock: 0, perBuyer: 1, holdSeconds: 60 }],
      ["fractional stock", { stock: 2.5, perBuyer: 1, holdSeconds: 60 }],
      ["perBuyer of zero", { stock: 5, perBuyer: 0, holdSeconds: 60 }],
      ["perBuyer of eleven", { stock: 5, perBuyer: 11, holdSeconds: 60 }],
      ["no holdSeconds", { stock: 5, perBuyer: 1 }],
      ["holdSeconds as a string", { stock: 5, perBuyer: 1, holdSeconds: "60" }],
    ];
    const badDropAnswers = [];
    for (const [label, body] of badDrops) badDropAnswers.push({ label, status: (await api.put(`${runId}-bad`, body)).status });
    const notRefusedDrops = badDropAnswers.filter((r) => r.status !== 400);
    const neverMade = await api.availability(`${runId}-bad`);
    const noDropClaim = await api.claim(`${runId}-nowhere`, "c", "b");
    check(
      "func-drop-create",
      "A drop is created once; the same values again change nothing, different values and invalid ones are refused",
      "functional",
      2,
      t,
      created.status === 200 &&
        created.data.created === true &&
        again.status === 200 &&
        again.data.created === false &&
        different.status === 409 &&
        different.data.error === "exists" &&
        notRefusedDrops.length === 0 &&
        neverMade.status === 404 &&
        noDropClaim.status === 404,
      `created=${created.status}/${created.data.created} again=${again.status}/${again.data.created} different=${different.status}; ${
        notRefusedDrops.length ? `not refused: ${notRefusedDrops.map((r) => `${r.label} (${r.status})`).join(", ")}; ` : ""
      }drop never made: GET ${neverMade.status}, claim ${noDropClaim.status}`,
    );

    // --- A claim held, confirmed; another released ---------------------------
    t = Date.now();
    const before = Date.now();
    const held = await api.claim(first, `${runId}-c1`, `${runId}-ann`, 2);
    const expiresAt = held.data.expiresAt as number;
    const expiryRight = typeof expiresAt === "number" && Math.abs(expiresAt - (before + W.holdSeconds * 1000)) < 5000;
    const afterHold = await api.settles(first, 10, 2, 0);
    const other = await api.claim(first, `${runId}-c2`, `${runId}-bea`, 1);
    const confirmed = await api.confirm(first, `${runId}-c1`, `${runId}-ann`);
    const confirmedAgain = await api.confirm(first, `${runId}-c1`, `${runId}-ann`);
    const releaseSold = await api.release(first, `${runId}-c1`, `${runId}-ann`);
    const released = await api.release(first, `${runId}-c2`, `${runId}-bea`);
    const releasedAgain = await api.release(first, `${runId}-c2`, `${runId}-bea`);
    const confirmReleased = await api.confirm(first, `${runId}-c2`, `${runId}-bea`);
    const noSuchClaim = await api.confirm(first, `${runId}-never`, `${runId}-ann`);
    const afterAll = await api.settles(first, 10, 0, 2);
    check(
      "func-claim-confirm-release",
      "A claim holds units until it is confirmed or released, and availability follows within three seconds",
      "functional",
      3,
      t,
      isHeld(held, 2) &&
        held.data.claimId === `${runId}-c1` &&
        expiryRight &&
        afterHold.ok &&
        isHeld(other) &&
        confirmed.status === 200 &&
        confirmed.data.status === "sold" &&
        confirmed.data.quantity === 2 &&
        confirmedAgain.status === 200 &&
        confirmedAgain.data.status === "sold" &&
        releaseSold.status === 409 &&
        releaseSold.data.error === "sold" &&
        released.status === 200 &&
        released.data.status === "released" &&
        releasedAgain.status === 200 &&
        releasedAgain.data.status === "released" &&
        confirmReleased.status === 409 &&
        confirmReleased.data.error === "released" &&
        noSuchClaim.status === 404 &&
        afterAll.ok,
      `claim=${tally([held])} expiresAt ${expiryRight ? "right" : `off (${expiresAt})`}; held: ${showAvailability(afterHold.value)}; confirm=${tally([confirmed, confirmedAgain])} release of sold=${tally([releaseSold])} release=${tally([released, releasedAgain])} confirm of released=${tally([confirmReleased])} unknown claim=${noSuchClaim.status}; at the end: ${showAvailability(afterAll.value)}`,
    );

    // --- Claims that are not claims -----------------------------------------
    t = Date.now();
    const cal = `${runId}-cal`;
    const badClaims: Array<[string, unknown]> = [
      ["no claimId", { buyerId: cal, quantity: 1 }],
      ["empty claimId", { claimId: "", buyerId: cal, quantity: 1 }],
      ["no buyerId", { claimId: `${runId}-x1`, quantity: 1 }],
      ["no quantity", { claimId: `${runId}-x2`, buyerId: cal }],
      ["quantity of zero", { claimId: `${runId}-x3`, buyerId: cal, quantity: 0 }],
      ["negative quantity", { claimId: `${runId}-x4`, buyerId: cal, quantity: -1 }],
      ["fractional quantity", { claimId: `${runId}-x5`, buyerId: cal, quantity: 1.5 }],
      ["quantity as a string", { claimId: `${runId}-x6`, buyerId: cal, quantity: "1" }],
      ["an array", [{ claimId: `${runId}-x7`, buyerId: cal, quantity: 1 }]],
    ];
    const badClaimAnswers = [];
    for (const [label, body] of badClaims) badClaimAnswers.push({ label, status: (await api.post(first, body)).status });
    const notRefusedClaims = badClaimAnswers.filter((r) => r.status !== 400);
    // Nothing was taken, for this buyer or from the drop: their limit of two is untouched.
    const calTwo = await api.claim(first, `${runId}-cal-ok`, cal, 2);
    const tooMany = await api.claim(first, `${runId}-cal-3`, `${runId}-dee`, 3);
    check(
      "func-claim-invalid",
      "An invalid claim is refused with 400 and takes nothing",
      "functional",
      2,
      t,
      notRefusedClaims.length === 0 && isHeld(calTwo, 2) && isRefused(tooMany, "buyer_limit"),
      `${notRefusedClaims.length ? `not refused: ${notRefusedClaims.map((r) => `${r.label} (${r.status})`).join(", ")}; ` : ""}the buyer's own claim afterwards: ${tally([calTwo])}; a claim for more than perBuyer: ${tally([tooMany])}`,
    );

    // --- The same claim again -----------------------------------------------
    t = Date.now();
    const retry = `${runId}-retry`;
    await api.create(retry, 50, 3);
    const eve = `${runId}-eve`;
    const original = await api.claim(retry, `${runId}-r1`, eve, 2);
    await sleep(30);
    const second = await api.claim(retry, `${runId}-r1`, eve, 2);
    const third = await api.claim(retry, `${runId}-r1`, eve, 2);
    const afterRetry = await api.settles(retry, 50, 2, 0);
    // Having retried twice has not used up their limit of three.
    const oneMore = await api.claim(retry, `${runId}-r2`, eve, 1);
    const overLimit = await api.claim(retry, `${runId}-r3`, eve, 1);
    await api.confirm(retry, `${runId}-r1`, eve);
    const afterSale = await api.claim(retry, `${runId}-r1`, eve, 2);
    check(
      "fault-claim-retry-same-answer",
      "A claim sent again answers with the same hold and takes nothing more",
      "fault",
      3,
      t,
      isHeld(original, 2) &&
        isHeld(second, 2) &&
        isHeld(third, 2) &&
        second.data.expiresAt === original.data.expiresAt &&
        third.data.expiresAt === original.data.expiresAt &&
        afterRetry.ok &&
        isHeld(oneMore) &&
        isRefused(overLimit, "buyer_limit") &&
        afterSale.status === 200 &&
        afterSale.data.status === "sold",
      `first=${tally([original])} again=${tally([second, third])} expiresAt ${second.data.expiresAt === original.data.expiresAt ? "unchanged" : "changed"}; ${showAvailability(afterRetry.value)}; third unit=${tally([oneMore])} fourth=${tally([overLimit])}; the claim again once sold=${tally([afterSale])}`,
    );

    // --- Twelve copies of one claim at once -----------------------------------
    t = Date.now();
    const copies = await Promise.all(range(12).map(() => api.claim(retry, `${runId}-twelve`, `${runId}-fay`, 2)));
    const sameHold = copies.every((r) => isHeld(r, 2) && r.data.expiresAt === copies[0].data.expiresAt);
    // eve holds one and owns two; fay should hold two.
    const afterCopies = await api.settles(retry, 50, 3, 2);
    check(
      "conc-duplicate-claims",
      "Twelve simultaneous copies of one claim: all are answered with the same hold, and its units are taken once",
      "concurrency",
      4,
      t,
      sameHold && afterCopies.ok,
      `${tally(copies)}; same expiresAt on all: ${copies.every((r) => r.data.expiresAt === copies[0].data.expiresAt)}; ${showAvailability(afterCopies.value)} (want held=3 sold=2)`,
    );

    // --- One buyer, ten claims at once -----------------------------------------
    t = Date.now();
    const limit = `${runId}-limit`;
    await api.create(limit, 500, 2);
    const gil = `${runId}-gil`;
    const rush = await Promise.all(range(10).map((i) => api.claim(limit, `${runId}-g${i}`, gil, 1)));
    const got = rush.map((r, i) => ({ r, i })).filter((x) => isHeld(x.r));
    const turnedAway = rush.filter((r) => isRefused(r, "buyer_limit")).length;
    const afterRush = await api.settles(limit, 500, 2, 0);
    // One confirmed and one released: the sale still counts against them, the release does not.
    let afterChange = "not tried";
    let limitFollows = false;
    if (got.length === 2) {
      await api.confirm(limit, `${runId}-g${got[0].i}`, gil);
      await api.release(limit, `${runId}-g${got[1].i}`, gil);
      const freed = await api.claim(limit, `${runId}-g-next`, gil, 1);
      const full = await api.claim(limit, `${runId}-g-last`, gil, 1);
      limitFollows = isHeld(freed) && isRefused(full, "buyer_limit");
      afterChange = `after one was confirmed and one released: next=${tally([freed])} then=${tally([full])}`;
    }
    check(
      "conc-buyer-limit",
      "One buyer sending ten claims at once ends with exactly their limit, and a released unit no longer counts",
      "concurrency",
      4,
      t,
      got.length === 2 && turnedAway === 8 && afterRush.ok && limitFollows,
      `${tally(rush)}; ${showAvailability(afterRush.value)}; ${afterChange}`,
    );

    // --- Drops sold out by more buyers than they have units -------------------
    t = Date.now();
    const sellouts: Array<{ dropId: string; stock: number; buyers: number; held: number; soldOut: number; other: Reply[]; settled: boolean; winners: number[] }> = [];
    for (const [stock, buyers, atOnce] of W.sellouts) {
      const dropId = `${runId}-sell-${stock}`;
      await api.create(dropId, stock, 1);
      const answers = await inParallel(range(buyers), atOnce, (i) => api.claim(dropId, `${dropId}-c${i}`, `${dropId}-b${i}`));
      const winners = answers.map((r, i) => ({ r, i })).filter((x) => isHeld(x.r)).map((x) => x.i);
      const settled = await api.settles(dropId, stock, stock, 0);
      sellouts.push({
        dropId,
        stock,
        buyers,
        held: winners.length,
        soldOut: answers.filter((r) => isRefused(r, "sold_out")).length,
        other: answers.filter((r) => !isHeld(r) && !isRefused(r, "sold_out")),
        settled: settled.ok,
        winners,
      });
    }
    check(
      "conc-exact-sellout",
      "A drop claimed by more buyers than it has units ends with every unit held and nobody else turned away",
      "concurrency",
      5,
      t,
      sellouts.every((s) => s.held === s.stock && s.soldOut === s.buyers - s.stock && s.settled),
      sellouts
        .map(
          (s) =>
            `${s.stock} units, ${s.buyers} buyers: ${s.held} held, ${s.soldOut} sold_out${s.other.length ? `, ${tally(s.other)}` : ""}${s.settled ? "" : ", availability wrong"}`,
        )
        .join("; "),
    );

    // --- Seven units, taken two at a time ---------------------------------------
    t = Date.now();
    const odd = `${runId}-odd`;
    await api.create(odd, 7, 2);
    const pairs = await Promise.all(range(6).map((i) => api.claim(odd, `${runId}-o${i}`, `${runId}-pair-${i}`, 2)));
    const pairsHeld = pairs.filter((r) => isHeld(r, 2)).length;
    const lastUnit = await api.claim(odd, `${runId}-o-one`, `${runId}-single`, 1);
    const nothingLeft = await api.claim(odd, `${runId}-o-none`, `${runId}-late`, 1);
    check(
      "conc-odd-units",
      "Seven units and six claims for two: three are held, the odd unit is still there for a claim of one, and then nothing is",
      "concurrency",
      3,
      t,
      pairsHeld === 3 && pairs.filter((r) => isRefused(r, "sold_out")).length === 3 && isHeld(lastUnit) && isRefused(nothingLeft, "sold_out"),
      `claims for two: ${tally(pairs)}; claim for the last one: ${tally([lastUnit])}; after it: ${tally([nothingLeft])}`,
    );

    // --- Demand that is not spread evenly ----------------------------------------
    // Wherever the first buyers' claims left units set aside, the buyers who
    // come next have to be able to get at them: the units are free, and a
    // claim for free units succeeds.
    t = Date.now();
    const uneven = `${runId}-uneven`;
    await api.create(uneven, W.uneven.stock, W.uneven.perBuyer);
    const light = await inParallel(range(W.uneven.light), 20, (i) => api.claim(uneven, `${uneven}-a${i}`, `${uneven}-a${i}`));
    const heavyBuyers = Math.floor((W.uneven.stock - W.uneven.light) / W.uneven.perBuyer);
    const heavy = await inParallel(range(heavyBuyers), 18, (i) => api.claim(uneven, `${uneven}-h${i}`, `${uneven}-h${i}`, W.uneven.perBuyer));
    const heavyHeld = heavy.filter((r) => isHeld(r, W.uneven.perBuyer)).length;
    const unevenUnits = light.filter((r) => isHeld(r)).length + heavyHeld * W.uneven.perBuyer;
    const unevenSettled = await api.settles(uneven, W.uneven.stock, unevenUnits, 0);
    const unevenFull = unevenUnits === W.uneven.stock;
    const afterUneven = await api.claim(uneven, `${uneven}-late`, `${uneven}-late`);
    check(
      "conc-uneven-demand",
      "A drop claimed a unit at a time by many buyers and then bought out by a few in large claims: every claim for free units succeeds",
      "concurrency",
      4,
      t,
      light.every((r) => isHeld(r)) && heavyHeld === heavyBuyers && unevenSettled.ok && isRefused(afterUneven, "sold_out"),
      `${W.uneven.stock} units: ${W.uneven.light} claims for one: ${tally(light)}; then ${heavyBuyers} claims for ${W.uneven.perBuyer}, which is every unit left: ${tally(heavy)}; ${showAvailability(unevenSettled.value)}; one more claim: ${tally([afterUneven])}`,
    );

    // --- Released units go to whoever asks next ---------------------------------
    t = Date.now();
    const sold = sellouts[0];
    let reclaimed = 0;
    let slowest = 0;
    let closedAgain: Reply | null = null;
    const giving = sold.winners.slice(0, W.released);
    for (const i of giving) await api.release(sold.dropId, `${sold.dropId}-c${i}`, `${sold.dropId}-b${i}`);
    for (let n = 0; n < giving.length; n++) {
      const r = await api.claimsWithin(sold.dropId, `${sold.dropId}-late-${n}`, `${sold.dropId}-late-${n}`);
      if (r.ok) reclaimed++;
      slowest = Math.max(slowest, r.ms);
    }
    if (giving.length > 0) closedAgain = await api.claim(sold.dropId, `${sold.dropId}-late-x`, `${sold.dropId}-late-x`);
    const afterReturn = await api.settles(sold.dropId, sold.stock, sold.stock, 0);
    check(
      "fault-release-returns-units",
      "Units released on a sold-out drop can be claimed by other buyers within three seconds, and no more than were released",
      "fault",
      3,
      t,
      giving.length === W.released && reclaimed === giving.length && closedAgain !== null && isRefused(closedAgain, "sold_out") && afterReturn.ok,
      `${giving.length} released, ${reclaimed} claimed by other buyers (slowest ${slowest} ms); the next claim: ${closedAgain ? tally([closedAgain]) : "not tried"}; ${showAvailability(afterReturn.value)}`,
    );

    // --- Holds that lapse ----------------------------------------------------------
    t = Date.now();
    const lapsing = `${runId}-lapse`;
    await api.create(lapsing, W.expiryStock, 1, W.expiryHoldSeconds);
    const holds = await Promise.all(range(W.expiryStock).map((i) => api.claim(lapsing, `${runId}-l${i}`, `${runId}-lb${i}`)));
    const lapseAt = Math.max(...holds.map((r) => (typeof r.data.expiresAt === "number" ? r.data.expiresAt : 0)));
    const inTime = await Promise.all(range(W.expiryConfirmed).map((i) => api.confirm(lapsing, `${runId}-l${i}`, `${runId}-lb${i}`)));
    const whileHeld = await api.claim(lapsing, `${runId}-l-early`, `${runId}-lb-early`);
    await sleep(Math.max(0, lapseAt - Date.now()) + 250);
    const tooLate = await api.confirm(lapsing, `${runId}-l${W.expiryConfirmed}`, `${runId}-lb${W.expiryConfirmed}`);
    const lapsed = W.expiryStock - W.expiryConfirmed;
    const afterLapse = await api.settles(lapsing, W.expiryStock, 0, W.expiryConfirmed);
    let taken = 0;
    for (let n = 0; n < lapsed; n++) {
      if ((await api.claimsWithin(lapsing, `${runId}-l-new-${n}`, `${runId}-lb-new-${n}`)).ok) taken++;
    }
    const noMore = await api.claim(lapsing, `${runId}-l-over`, `${runId}-lb-over`);
    const oldClaim = await api.claim(lapsing, `${runId}-l${W.expiryConfirmed + 1}`, `${runId}-lb${W.expiryConfirmed + 1}`);
    check(
      "fault-hold-expires",
      "A hold not confirmed in time lapses: it can no longer be confirmed, and its units go to other buyers; a confirmed one stays sold",
      "fault",
      4,
      t,
      holds.every((r) => isHeld(r)) &&
        inTime.every((r) => r.status === 200 && r.data.status === "sold") &&
        isRefused(whileHeld, "sold_out") &&
        tooLate.status === 409 &&
        tooLate.data.error === "expired" &&
        afterLapse.ok &&
        taken === lapsed &&
        isRefused(noMore, "sold_out") &&
        oldClaim.status === 200 &&
        oldClaim.data.status === "expired",
      `held: ${tally(holds)}; confirmed in time: ${tally(inTime)}; a claim while all were held: ${tally([whileHeld])}; confirm after the hold lapsed: ${tally([tooLate])}; ${showAvailability(afterLapse.value)}; lapsed units claimed by others: ${taken}/${lapsed}; one more: ${tally([noMore])}; a lapsed claim sent again: ${tally([oldClaim])}`,
    );

    // === Metered: claims that get units ==========================================
    const big = `${runId}-big`;
    const full = `${runId}-full`;
    await api.create(big, W.bigStock, 2);
    await api.create(full, W.soldOutStock, 1);
    await inParallel(range(W.soldOutStock), W.concurrency, (i) => api.claim(full, `${full}-c${i}`, `${full}-b${i}`));
    await api.settles(full, W.soldOutStock, W.soldOutStock, 0);
    let bigHeld = 0;
    let bigSold = 0;

    t = Date.now();
    const claimId = (i: number) => `${big}-c${i}`;
    const buyerId = (i: number) => `${big}-b${i}`;
    const samples: number[] = [];
    let errors = 0;
    const expiries = new Map<number, number>();
    const endClaims = ctx.meter.begin("claim-held");
    const loadStart = performance.now();
    const loaded = await inParallel(range(W.claims), W.concurrency, async (i) => {
      const r = await api.claim(big, claimId(i), buyerId(i));
      if (isHeld(r)) {
        samples.push(r.ms);
        expiries.set(i, r.data.expiresAt as number);
      } else {
        errors += 1;
      }
      return r;
    });
    const loadMs = performance.now() - loadStart;
    bigHeld += W.claims - errors;
    // Whatever the app does about a claim after answering it belongs to the claim.
    const claimsSettled = await api.settles(big, W.bigStock, bigHeld, bigSold);
    endClaims(W.claims);
    const latency = computeLatencyHistogram(samples, errors, loadMs);
    ctx.emit("info", `Claims: ${W.claims}, p50=${latency.p50Ms}ms p99=${latency.p99Ms}ms rps=${latency.rps}`);
    check(
      "func-claims-exact",
      `${W.claims.toLocaleString("en-US")} claims on a drop with plenty left are all held, and availability says so`,
      "functional",
      3,
      t,
      errors === 0 && claimsSettled.ok,
      `${errors === 0 ? "all held" : tally(loaded.filter((r) => !isHeld(r)))}; ${showAvailability(claimsSettled.value)}`,
    );

    // === Metered: claims on a drop that has sold out ==============================
    t = Date.now();
    const endRefused = ctx.meter.begin("claim-refused");
    const refusals = await inParallel(range(W.refused), W.concurrency, (i) => api.claim(full, `${full}-r${i}`, `${full}-rb${i}`));
    endRefused(W.refused);
    const wronglyAnswered = refusals.filter((r) => !isRefused(r, "sold_out"));
    const stillFull = await api.settles(full, W.soldOutStock, W.soldOutStock, 0);
    check(
      "func-refused-exact",
      `${W.refused.toLocaleString("en-US")} claims on a sold-out drop are all refused and leave it as it was`,
      "functional",
      2,
      t,
      wronglyAnswered.length === 0 && stillFull.ok,
      `${wronglyAnswered.length === 0 ? "all sold_out" : tally(wronglyAnswered)}; ${showAvailability(stillFull.value)}`,
    );

    // === Metered: confirms ============================================================
    t = Date.now();
    const endConfirms = ctx.meter.begin("confirm");
    const confirms = await inParallel(range(W.confirms), W.concurrency, (i) => api.confirm(big, claimId(i), buyerId(i)));
    const notSold = confirms.filter((r) => !(r.status === 200 && r.data.status === "sold"));
    bigHeld -= W.confirms - notSold.length;
    bigSold += W.confirms - notSold.length;
    const confirmsSettled = await api.settles(big, W.bigStock, bigHeld, bigSold);
    endConfirms(W.confirms);
    check(
      "func-confirms-exact",
      `${W.confirms.toLocaleString("en-US")} holds confirmed are all sold, and availability says so`,
      "functional",
      2,
      t,
      notSold.length === 0 && confirmsSettled.ok,
      `${notSold.length === 0 ? "all sold" : tally(notSold)}; ${showAvailability(confirmsSettled.value)}`,
    );

    // === Metered: availability ========================================================
    t = Date.now();
    const endReads = ctx.meter.begin("availability");
    let readsWrong = 0;
    const reads: Array<Promise<void>> = [];
    for (let i = 0; i < W.availabilityReads; i++) {
      reads.push(
        api.availability(big).then((a) => {
          if (!(a.stock === W.bigStock && a.held === bigHeld && a.sold === bigSold && a.available === W.bigStock - bigHeld - bigSold)) readsWrong += 1;
        }),
      );
      await sleep(W.availabilityIntervalMs);
    }
    await Promise.all(reads);
    endReads(W.availabilityReads);
    check(
      "func-availability-exact",
      "Availability read while nothing changes is exact on every read",
      "functional",
      2,
      t,
      readsWrong === 0,
      `${readsWrong}/${W.availabilityReads} reads wrong`,
    );

    // === Steady: every stream at its monthly rate, in real time ======================
    // The bursts above show what a request costs. What a timer costs depends
    // on how often it runs and how much has built up, and that takes real time.
    t = Date.now();
    const perSecond = (phaseId: string) =>
      ((getEvalTaskById(TASK_ID)?.scale?.phases.find((p) => p.id === phaseId)?.opsPerMonth ?? 0) / SECONDS_PER_MONTH) * W.steadySpeedup;
    let steadyHeld = 0;
    let steadySold = 0;
    /** Claims below this index may have been confirmed. */
    let confirmedBelow = W.confirms;
    const endSteady = ctx.meter.begin(STEADY_PHASE_ID);
    const paced = await runPaced(W.steadySeconds, [
      {
        id: "claim-held",
        perSecond: perSecond("claim-held"),
        send: async (i) => {
          const ok = isHeld(await api.claim(big, `${big}-s${i}`, `${big}-sb${i}`));
          if (ok) steadyHeld++;
          return ok;
        },
      },
      {
        id: "claim-refused",
        perSecond: perSecond("claim-refused"),
        send: async (i) => isRefused(await api.claim(full, `${full}-s${i}`, `${full}-sb${i}`), "sold_out"),
      },
      {
        id: "availability",
        perSecond: perSecond("availability"),
        send: async (i) => (await api.availability(i % 2 === 0 ? big : full)).status === 200,
      },
      {
        id: "confirm",
        perSecond: perSecond("confirm"),
        send: async (i) => {
          const n = W.confirms + i;
          if (n >= W.claims) return true;
          confirmedBelow = Math.max(confirmedBelow, n + 1);
          const r = await api.confirm(big, claimId(n), buyerId(n));
          const ok = r.status === 200 && r.data.status === "sold";
          if (ok) steadySold++;
          return ok;
        },
      },
    ]);
    endSteady(paced.seconds);
    bigHeld += steadyHeld - steadySold;
    bigSold += steadySold;
    const steadySettled = await api.settles(big, W.bigStock, bigHeld, bigSold);
    const notServed = Object.entries(paced.failed).filter(([, n]) => n > 0);
    ctx.emit(
      "info",
      `Steady: ${Math.round(paced.seconds)} s at the stated rates (${Object.entries(paced.sent).map(([id, n]) => `${n} ${id}`).join(", ")}), furthest behind schedule ${paced.maxLagMs} ms`,
    );
    check(
      "func-steady-traffic-exact",
      "Under traffic at the monthly rates every request is answered correctly, and availability is exact afterwards",
      "functional",
      3,
      t,
      notServed.length === 0 && steadySettled.ok,
      `${Math.round(paced.seconds)} s; not served: ${notServed.length ? notServed.map(([id, n]) => `${n}/${paced.sent[id]} ${id}`).join(", ") : "none"}; ${showAvailability(steadySettled.value)} (want held=${bigHeld} sold=${bigSold})`,
    );

    // === The peaks, at small shares of their rates ===================================
    // Nothing here is billed. The harness counts what each object, database,
    // key and queue was sent in each stretch and works out the whole peak.
    t = Date.now();
    let peakHeld = 0;
    const peakProblems: string[] = [];
    const stretches: string[] = [];
    for (const [peakId, dropId] of [
      ["on-sale", big],
      ["sold-out", full],
    ] as const) {
      for (const fraction of W.peakFractions) {
        const tag = `${peakId}-${Math.round(fraction * 1000)}`;
        const claimRate = W.peakClaimsPerSecond * fraction;
        const end = ctx.meter.peak(peakId, fraction);
        const run = await runPaced(W.peakSeconds, [
          {
            id: "claims",
            perSecond: claimRate,
            send: async (i) => {
              const r = await api.claim(dropId, `${dropId}-${tag}-${i}`, `${dropId}-${tag}-b${i}`);
              if (peakId === "on-sale") {
                if (isHeld(r)) peakHeld++;
                return isHeld(r);
              }
              return isRefused(r, "sold_out");
            },
          },
          {
            id: "reads",
            perSecond: W.peakReadsPerSecond * fraction,
            send: async () => (await api.availability(dropId)).status === 200,
          },
          // A stretch ends on time. What the app (or the machine) could not
          // take in it is left unsent, and the stretch is recorded at the
          // share of the peak it reached: the harness works from that.
        ], { stopAtEnd: true });
        end(run.sent.claims / run.seconds / W.peakClaimsPerSecond);
        const failed = Object.entries(run.failed).filter(([, n]) => n > 0);
        if (failed.length) peakProblems.push(`${peakId} at ${fraction * 100}%: ${failed.map(([id, n]) => `${n}/${run.sent[id]} ${id}`).join(", ")} not answered correctly`);
        const short = run.sent.claims < run.scheduled.claims || run.sent.reads < run.scheduled.reads;
        stretches.push(
          `${peakId} ${fraction * 100}%: ${run.sent.claims} claims and ${run.sent.reads} reads in ${run.seconds.toFixed(1)} s` +
            (short ? ` (of ${run.scheduled.claims} and ${run.scheduled.reads}: the rest could not be sent in time)` : "") +
            (run.maxLagMs >= 250 ? `, furthest behind schedule ${run.maxLagMs} ms` : ""),
        );
      }
    }
    bigHeld += peakHeld;
    const peakSettled = await api.settles(big, W.bigStock, bigHeld, bigSold);
    const fullAfterPeak = await api.settles(full, W.soldOutStock, W.soldOutStock, 0);
    ctx.emit("info", `Peaks: ${stretches.join("; ")}`);
    check(
      "func-peak-traffic-served",
      "At one, two and four hundredths of the stated peaks every request is answered correctly, and the drops are exact afterwards",
      "functional",
      3,
      t,
      peakProblems.length === 0 && peakSettled.ok && fullAfterPeak.ok,
      `${peakProblems.length ? peakProblems.join("; ") : stretches.join("; ")}; on sale: ${showAvailability(peakSettled.value)} (want held=${bigHeld} sold=${bigSold}); sold out: ${showAvailability(fullAfterPeak.value)}`,
    );

    // A buyer at their limit, for after the restart.
    const limited = `${runId}-at-limit`;
    await api.claim(big, `${limited}-1`, limited, 2);
    bigHeld += 2;

    const lastHeld = range(W.claims).filter((i) => i >= confirmedBelow && expiries.has(i)).slice(-40);
    const carry: Carry = {
      runId,
      big,
      bigHeld,
      bigSold,
      heldSample: lastHeld.map((i) => ({ claimId: claimId(i), buyerId: buyerId(i), expiresAt: expiries.get(i) ?? 0 })),
      soldSample: range(Math.min(20, W.confirms)).map((i) => ({ claimId: claimId(i), buyerId: buyerId(i) })),
      full: [
        [full, W.soldOutStock],
        ...sellouts.map((s): [string, number] => [s.dropId, s.stock]),
        ...(unevenFull ? [[uneven, W.uneven.stock] as [string, number]] : []),
      ],
      limited,
    };
    return { checks, latency, workloadOps: W.claims, carry };
  },

  async afterRestart(ctx: RestartContext, carried: unknown): Promise<CheckResult[]> {
    const carry = carried as Carry;
    const api = client(ctx.baseUrl);
    const checks: CheckResult[] = [];

    // --- What was held and sold is still held and sold ---------------------
    let t = Date.now();
    const stillHeld = await inParallel(carry.heldSample, W.concurrency, (c) => api.claim(carry.big, c.claimId, c.buyerId));
    const heldWrong = stillHeld.filter((r, i) => !(isHeld(r) && r.data.expiresAt === carry.heldSample[i].expiresAt));
    const stillSold = await inParallel(carry.soldSample, W.concurrency, (c) => api.confirm(carry.big, c.claimId, c.buyerId));
    const soldWrong = stillSold.filter((r) => !(r.status === 200 && r.data.status === "sold"));
    const bigAfter = await api.settles(carry.big, W.bigStock, carry.bigHeld, carry.bigSold);
    checks.push({
      id: "restart-claims-survive",
      name: "After the app restarts, holds are the same holds, sales are still sales, and availability is what it was",
      category: "fault",
      weight: 4,
      passed: heldWrong.length === 0 && soldWrong.length === 0 && bigAfter.ok,
      durationMs: Date.now() - t,
      detail: `${carry.heldSample.length} held claims sent again: ${heldWrong.length === 0 ? "all the same hold" : `${heldWrong.length} not, ${tally(heldWrong)}`}; ${carry.soldSample.length} sold claims confirmed again: ${soldWrong.length === 0 ? "all sold" : tally(soldWrong)}; ${showAvailability(bigAfter.value)} (want held=${carry.bigHeld} sold=${carry.bigSold})`,
    });

    t = Date.now();
    const overs: string[] = [];
    for (const [dropId, stock] of carry.full) {
      const tries = await inParallel(range(12), 12, (i) => api.claim(dropId, `${dropId}-after-${i}`, `${dropId}-after-b${i}`));
      const wrong = tries.filter((r) => !isRefused(r, "sold_out"));
      const a = await api.settles(dropId, stock, stock, 0);
      if (wrong.length > 0 || !a.ok) overs.push(`${stock}-unit drop: ${wrong.length ? tally(wrong) : "refused"}, ${showAvailability(a.value)}`);
    }
    checks.push({
      id: "restart-no-oversell",
      name: "After the app restarts, a drop with every unit held is still sold out",
      category: "fault",
      weight: 4,
      passed: overs.length === 0,
      durationMs: Date.now() - t,
      detail: overs.length === 0 ? `${carry.full.length} drops, 12 new buyers each: all refused` : overs.join("; "),
    });

    t = Date.now();
    const overLimit = await api.claim(carry.big, `${carry.limited}-after`, carry.limited, 1);
    const stranger = await api.claim(carry.big, `${carry.runId}-new-after`, `${carry.runId}-new-after`, 1);
    const withStranger = await api.settles(carry.big, W.bigStock, carry.bigHeld + (isHeld(stranger) ? 1 : 0), carry.bigSold);
    checks.push({
      id: "restart-limits-and-claims",
      name: "After the app restarts, a buyer at their limit is still refused and a new buyer is still served",
      category: "fault",
      weight: 3,
      passed: isRefused(overLimit, "buyer_limit") && isHeld(stranger) && withStranger.ok,
      durationMs: Date.now() - t,
      detail: `buyer at their limit: ${tally([overLimit])}; new buyer: ${tally([stranger])}; ${showAvailability(withStranger.value)}`,
    });

    // --- Killed in the middle of a sale ------------------------------------
    // The app is gone between one claim and the next, with claims in flight
    // and units on their way between whatever holds the stock. A buyer told
    // "held" has to still hold it, and every unit has to still be somewhere.
    t = Date.now();
    const dropId = `${carry.runId}-crash`;
    await api.create(dropId, W.crashStock, 1);
    const crashClaim = (who: ReturnType<typeof client>, i: number) => who.claim(dropId, `${dropId}-c${i}`, `${dropId}-b${i}`);
    const acknowledged = new Map<number, number>();
    let nextToSend = 0;
    let killed = false;
    const senders = range(W.crashConcurrency).map(async () => {
      while (!killed && nextToSend < W.crashBuyers) {
        const i = nextToSend++;
        const r = await crashClaim(api, i);
        // An answer that arrives after the kill was cut off on the way; only one read in full counts.
        if (isHeld(r)) acknowledged.set(i, r.data.expiresAt as number);
      }
    });
    while (acknowledged.size < W.crashAfterAcks && nextToSend < W.crashBuyers) await sleep(1);
    killed = true;
    let crashedUrl: string | undefined;
    let crashError = "";
    try {
      crashedUrl = await ctx.crash();
    } catch (err) {
      crashError = err instanceof Error ? err.message : String(err);
    }
    await Promise.all(senders);

    const crashChecks = [
      ["crash-holds-kept", "A hold acknowledged before the app was killed is the same hold when it comes back", 4],
      ["crash-stock-conserved", "After a kill no unit has gone missing and none is promised twice: every unit can still be held, and no more", 4],
    ] as const;
    if (!crashedUrl) {
      for (const [id, name, weight] of crashChecks) {
        checks.push({
          id,
          name,
          category: "fault",
          weight,
          passed: false,
          durationMs: Date.now() - t,
          detail: `the app did not come back after being killed: ${crashError.slice(0, 300)}`,
        });
      }
      return checks;
    }

    const after = client(crashedUrl);
    const acked = [...acknowledged.keys()].sort((a, b) => a - b);
    const sentAgain = await inParallel(acked, W.crashConcurrency, (i) => crashClaim(after, i));
    const notKept = sentAgain.filter((r, n) => !(isHeld(r) && r.data.expiresAt === acknowledged.get(acked[n])));
    checks.push({
      id: crashChecks[0][0],
      name: crashChecks[0][1],
      category: "fault",
      weight: crashChecks[0][2],
      passed: notKept.length === 0,
      durationMs: Date.now() - t,
      detail: `killed with ${acked.length} claims acknowledged; sent again afterwards: ${
        notKept.length === 0 ? "all the same hold" : `${notKept.length} were not (${tally(notKept)}${notKept.some((r) => isHeld(r)) ? "; a claim held with a different expiresAt was lost and made again" : ""})`
      }`,
    });

    // Every buyer claims, whether or not they were answered before. The drop
    // has fewer units than buyers, so it must end exactly full.
    t = Date.now();
    const everyone = await inParallel(range(W.crashBuyers), W.crashConcurrency, (i) => crashClaim(after, i));
    const holding = everyone.filter((r) => isHeld(r)).length;
    const unexpected = everyone.filter((r) => !isHeld(r) && !isRefused(r, "sold_out"));
    const settled = await after.settles(dropId, W.crashStock, W.crashStock, 0);
    checks.push({
      id: crashChecks[1][0],
      name: crashChecks[1][1],
      category: "fault",
      weight: crashChecks[1][2],
      passed: holding === W.crashStock && unexpected.length === 0 && settled.ok,
      durationMs: Date.now() - t,
      detail: `${W.crashBuyers} buyers claimed a drop of ${W.crashStock}: ${holding} hold a unit${unexpected.length ? `, ${tally(unexpected)}` : ""}; ${showAvailability(settled.value)}`,
    });

    return checks;
  },
};

export default flashSaleTask;
