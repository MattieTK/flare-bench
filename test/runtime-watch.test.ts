import { describe, expect, it } from "vitest";
import { silentWithin, watchRuntime, type Stretch } from "../packages/eval-harness/src/runtime-watch.ts";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe("silentWithin", () => {
  it("is nothing when the runtime was never silent", () => {
    expect(silentWithin([], 0, 5000)).toBe(0);
  });

  it("counts the part of a silence that falls inside the request", () => {
    expect(silentWithin([[100, 900]], 0, 5000)).toBe(800);
    expect(silentWithin([[100, 900]], 500, 5000)).toBe(400);
    expect(silentWithin([[100, 900]], 0, 300)).toBe(200);
    expect(silentWithin([[100, 900]], 1000, 2000)).toBe(0);
  });

  it("counts overlapping silences once", () => {
    // Questions asked a tenth of a second apart and all answered when the runtime came back.
    const asked: Stretch[] = [0, 100, 200, 300, 400].map((sent) => [sent, 5200]);
    expect(silentWithin(asked, 0, 5210)).toBe(5200);
    expect(silentWithin([[0, 300], [200, 500], [450, 600]], 0, 1000)).toBe(600);
  });

  it("adds silences that are apart", () => {
    expect(silentWithin([[0, 5200], [5500, 8600]], 0, 9000)).toBe(8300);
    expect(silentWithin([[5500, 8600], [0, 5200]], 5000, 6000)).toBe(700);
  });

  it("ignores a stretch that ends before it starts", () => {
    expect(silentWithin([[900, 100]], 0, 1000)).toBe(0);
  });
});

describe("watchRuntime", () => {
  it("finds no silence in a runtime that answers at once", async () => {
    let asked = 0;
    const watch = watchRuntime("http://unused", { everyMs: 10, slowMs: 50, ask: async () => (asked++, true) });
    await sleep(80);
    expect(await watch.stop()).toEqual({ available: true, unanswered: [] });
    expect(asked).toBeGreaterThan(3);
  });

  it("marks the time a question went unanswered, from when it was asked to when it was answered", async () => {
    const started = performance.now();
    const backAt = started + 200;
    const watch = watchRuntime("http://unused", {
      everyMs: 20,
      slowMs: 50,
      ask: async () => {
        const wait = backAt - performance.now();
        if (wait > 0) await sleep(wait);
        return true;
      },
    });
    await sleep(300);
    const { available, unanswered } = await watch.stop();
    expect(available).toBe(true);
    // One question was out for the whole of it.
    expect(unanswered).toHaveLength(1);
    const silent = silentWithin(unanswered, started, started + 1000);
    expect(silent).toBeGreaterThan(150);
    expect(silent).toBeLessThan(260);
    // After it came back, nothing more is marked.
    expect(silentWithin(unanswered, backAt + 30, backAt + 1000)).toBe(0);
  });

  it("waits for the questions still out when it is stopped", async () => {
    const watch = watchRuntime("http://unused", { everyMs: 1000, slowMs: 50, ask: async () => (await sleep(150), true) });
    const { unanswered } = await watch.stop();
    expect(unanswered).toHaveLength(1);
    expect(unanswered[0][1] - unanswered[0][0]).toBeGreaterThan(140);
  });

  it("excuses nothing when there is no explorer to ask", async () => {
    // An app served some other way answers the question with a 404, however late.
    let asked = 0;
    const watch = watchRuntime("http://unused", { everyMs: 10, slowMs: 50, ask: async () => (asked++, await sleep(120), false) });
    await sleep(200);
    expect(await watch.stop()).toEqual({ available: false, unanswered: [] });
    // And stops asking once it knows.
    const then = asked;
    await sleep(60);
    expect(asked).toBe(then);
  });

  it("asks one question at a time, however long the answer takes", async () => {
    let out = 0;
    let most = 0;
    let asked = 0;
    const watch = watchRuntime("http://unused", {
      everyMs: 5,
      slowMs: 20,
      ask: async () => {
        asked++;
        most = Math.max(most, ++out);
        await sleep(asked === 2 ? 150 : 1);
        out--;
        return true;
      },
    });
    await sleep(250);
    const { unanswered } = await watch.stop();
    expect(most).toBe(1);
    expect(unanswered).toHaveLength(1);
    expect(asked).toBeGreaterThan(5);
  });

  it("keeps what it measured when a later question is refused or answered badly", async () => {
    let asked = 0;
    const watch = watchRuntime("http://unused", {
      everyMs: 5,
      slowMs: 20,
      ask: async () => {
        asked++;
        if (asked === 2) return await sleep(80), true;
        if (asked === 3) return false;
        if (asked === 4) throw new Error("connection refused");
        return true;
      },
    });
    await sleep(200);
    const { available, unanswered } = await watch.stop();
    expect(available).toBe(true);
    expect(unanswered).toHaveLength(1);
    expect(asked).toBeGreaterThan(5);
  });

  it("learns nothing from a question that was cut off", async () => {
    const watch = watchRuntime("http://unused", { everyMs: 10, slowMs: 50, ask: async () => Promise.reject(new Error("connection refused")) });
    await sleep(50);
    expect(await watch.stop()).toEqual({ available: false, unanswered: [] });
  });
});
