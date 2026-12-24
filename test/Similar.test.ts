import { describe, test } from "node:test";
import assert from "node:assert/strict";
import type { Action } from "@xchainjs/xchain-midgard";
import { MAYA, THORCHAIN } from "../src/domain/Protocol.ts";
import { heightCutoffs } from "../src/fixtures/Anonymise.ts";
import { fieldDiff, findSimilar, inRange, randomHeight, searchRange } from "../src/fixtures/Similar.ts";
import { THORNODE_V1_LAST_HEIGHT } from "../src/sources/thorchain/ThornodeService.ts";

const TIP = 40_000_000;
const MONTH = 30 * 14_400;

const swap = (height: number, overrides: any = {}) =>
  ({
    date: "1900000000000000000",
    height: String(height),
    status: "success",
    type: "swap",
    in: [{ address: "a", txID: `IN-${height}`, coins: [{ asset: "BTC.BTC", amount: "1" }] }],
    out: [{ address: "b", txID: "", coins: [{ asset: "THOR.RUNE", amount: "1" }] }],
    metadata: { swap: { txType: "swap", memo: "=:THOR.RUNE:b" } },
    ...overrides,
  }) as unknown as Action;

describe("searchRange", () => {
  test("stays between the cutoffs around the tx", () => {
    const failedFee = THORCHAIN.failedTxFeeFromHeight!;
    const last = heightCutoffs(THORCHAIN).at(-1)!;

    assert.deepEqual(searchRange(THORCHAIN, "swap", 5_000_000, TIP), {
      from: 1,
      until: failedFee,
      own: 5_000_000,
      gap: MONTH,
    });
    // A cutoff's own block is the first of the rules after it
    assert.equal(searchRange(THORCHAIN, "swap", failedFee, TIP).from, failedFee);
    assert.equal(searchRange(THORCHAIN, "swap", failedFee, TIP).until, THORNODE_V1_LAST_HEIGHT + 1);
    assert.equal(searchRange(THORCHAIN, "swap", THORNODE_V1_LAST_HEIGHT + 1, TIP).from, THORNODE_V1_LAST_HEIGHT + 1);
    assert.partialDeepStrictEqual(searchRange(THORCHAIN, "swap", last + 1, TIP), { from: last, until: TIP + 1 });
  });

  test("leaves out less when the range is short", () => {
    const [from, until] = heightCutoffs(MAYA);
    const range = searchRange(MAYA, "swap", from + 10, TIP);

    assert.partialDeepStrictEqual(range, { from, until, gap: Math.floor((until - from) / 6) });
    assert.ok(range.gap < MONTH);
  });

  test("splits only THORChain's blocks at its v1 end", () => {
    const own = THORNODE_V1_LAST_HEIGHT + 1_000;
    assert.partialDeepStrictEqual(searchRange(MAYA, "swap", own, TIP), {
      from: heightCutoffs(MAYA).at(-1),
      until: TIP + 1,
    });
  });

  test("searches the latest blocks for a contract action, whatever its height", () => {
    for (const own of [20_000_000, TIP - 100]) {
      assert.deepEqual(searchRange(THORCHAIN, "contract", own, TIP), {
        from: TIP - MONTH,
        until: TIP + 1,
        own,
        gap: Math.floor((MONTH + 1) / 6),
      });
    }
  });
});

describe("randomHeight", () => {
  test("gives every height of the range but those left out", () => {
    // Own height in the middle, at each end, and outside the range
    for (const own of [50, 10, 99, 0, 5, 500]) {
      const range = { from: 10, until: 100, own, gap: 7 };
      const allowed = Array.from({ length: 200 }, (_, height) => height).filter((height) => inRange(range, height));
      const drawn = allowed.map((_, i) => randomHeight(range, () => (i + 0.5) / allowed.length));

      assert.deepEqual(drawn, allowed, `own ${own}`);
    }
  });
});

describe("findSimilar", () => {
  const range = { from: 1, until: 1001, own: 500, gap: 100 };
  const at = (height: number) => (height < 400 ? (height - 1) / 799 : (height - 202) / 799) + 1e-9;
  const starts = (...heights: number[]) => {
    const queue = heights.map(at);
    return () => queue.shift() ?? 0;
  };
  const run = (options: Partial<Parameters<typeof findSimilar>[2]>, target = swap(500)) =>
    findSimilar(target, range, {
      count: 5,
      pages: 4,
      isPrivate: () => false,
      getPage: async () => ({ actions: [] }),
      onError: () => {},
      ...options,
    });
  const heights = (matches: Awaited<ReturnType<typeof findSimilar>>) => matches.map((m) => Number(m.action.height));

  test("takes one tx from each start, never the given one's neighbours, a private one or another shape", async () => {
    const pages: Record<number, Action[]> = {
      900: [swap(900, { type: "refund" }), swap(899), swap(898)],
      610: [swap(610, { in: [{ address: "mine", coins: [{ asset: "BTC.BTC" }] }] }), swap(600), swap(500), swap(400)],
      300: [swap(300)],
    };
    const matches = await run({
      count: 2,
      random: starts(900, 610, 300),
      isPrivate: (action) => action.in[0].address === "mine",
      getPage: async (height) => ({ actions: pages[height] }),
    });

    assert.deepEqual(heights(matches), [899, 300]);
  });

  test("pages back from a start until a match, and stops at the blocks left out", async () => {
    const asked: [number, string | undefined][] = [];
    const matches = await run({
      pages: 5,
      random: starts(900, 610, 300),
      getPage: async (height, token) => {
        asked.push([height, token]);
        if (height === 900)
          return { actions: [token ? swap(880) : swap(890, { status: "pending" })], nextPageToken: "t" };
        if (height === 610) return { actions: [swap(600)], nextPageToken: "u" };
        return { actions: [swap(token ? 280 : 290, { status: "pending" })], nextPageToken: "v" };
      },
    });

    assert.deepEqual(asked, [
      [900, undefined],
      [900, "t"],
      [610, undefined],
      [300, undefined],
      [300, "v"],
    ]);
    assert.deepEqual(heights(matches), [880]);
  });

  test("reads three pages at most from a start, and none after the last one", async () => {
    const asked: number[] = [];
    await run({
      pages: 5,
      random: starts(900, 300, 200),
      getPage: async (height) => {
        asked.push(height);
        return { actions: [swap(height, { status: "pending" })], nextPageToken: height === 900 ? "t" : undefined };
      },
    });

    assert.deepEqual(asked, [900, 900, 900, 300, 200]);
  });

  test("takes the next match from a start whose first one is already taken", async () => {
    const matches = await run({
      count: 2,
      random: starts(900, 901),
      getPage: async () => ({ actions: [swap(899), swap(898)] }),
    });

    assert.deepEqual(heights(matches), [899, 898]);
  });

  test("lists txs with the same fields first, and names the fields that differ", async () => {
    const streamed = {
      metadata: { swap: { txType: "swap", memo: "=:THOR.RUNE:b", streamingSwapMeta: { count: "2" } } },
    };
    const pages: Record<number, Action[]> = { 900: [swap(900, streamed)], 300: [swap(300, streamed), swap(299)] };
    const matches = await run({
      count: 2,
      random: starts(900, 300),
      getPage: async (height) => ({ actions: pages[height] }),
    });

    assert.deepEqual(heights(matches), [299, 900]);
    assert.deepEqual(matches[0].fields, []);
    assert.deepEqual(matches[1].fields, ["+metadata.swap.streamingSwapMeta", "+metadata.swap.streamingSwapMeta.count"]);
    assert.deepEqual(fieldDiff(swap(1, streamed), swap(2)), [
      "-metadata.swap.streamingSwapMeta",
      "-metadata.swap.streamingSwapMeta.count",
    ]);
  });

  test("stops when the time is up, with what it has found", async () => {
    let asked = 0;
    const matches = await run({
      random: starts(900, 300),
      expired: () => asked >= 2,
      getPage: async (height) => {
        asked++;
        return { actions: [height === 900 ? swap(900) : swap(300, { status: "pending" })], nextPageToken: "t" };
      },
    });

    assert.equal(asked, 2);
    assert.deepEqual(heights(matches), [900]);
  });

  test("tries another start when a search fails, and fails only when all do", async () => {
    const errors: string[] = [];
    const options = {
      random: starts(900, 300),
      onError: (error: Error) => void errors.push(error.message),
      count: 1,
      getPage: async (height: number) => {
        if (height === 900) throw new Error("timeout");
        return { actions: [swap(300)] };
      },
    };

    assert.deepEqual(heights(await run(options)), [300]);
    assert.deepEqual(errors, ["timeout"]);
    await assert.rejects(run({ getPage: async () => Promise.reject(new Error("down")) }), /down/);
  });
});
