import { describe, mock, test } from "node:test";
import assert from "node:assert/strict";
import fs from "fs-extra";
import os from "os";
import path from "path";
import { http } from "../src/sources/http.ts";
import { RecordStore } from "../src/sources/store/RecordStore.ts";
import { MidgardService } from "../src/sources/thorchain/MidgardService.ts";
import { BRUNE_PRICE_KEY, FinCandles, fromFixed } from "../src/sources/rujira/FinCandles.ts";
import { PriceSource } from "../src/sources/Prices.ts";
import { readCaseInput, runCase, toBundle } from "../src/fixtures/GoldenCase.ts";

const tempDir = () => fs.mkdtempSync(path.join(os.tmpdir(), "tc-ct-fin-candles-"));
const at = (iso: string) => new Date(iso);
// Rujira's API answering a candles query with these candles, each [bin, close]
const candles = (bins: [string, string][]) =>
  mock.method(http, "get", async () => ({
    data: { data: { node: { candles: { edges: bins.map(([bin, close]) => ({ node: { bin, close } })) } } } },
  }));

describe("bRUNE's price on FIN (docs/specs/prices.md, bRUNE)", () => {
  test("a 12-decimal fixed-point price is read as a decimal", () => {
    assert.equal(fromFixed("1011014228438"), "1.011014228438");
    assert.equal(fromFixed("1000000000000"), "1");
    assert.equal(fromFixed("990000000000"), "0.99");
  });

  test("the close of the latest candle at or before the bucket; final once a later one is there", async () => {
    const get = candles([
      ["2026-06-01T11:55:00Z", "1000000000000"],
      ["2026-06-01T12:00:00Z", "1010000000000"],
      ["2026-06-01T12:05:00Z", "1020000000000"],
    ]);
    const store = new RecordStore(tempDir());
    assert.equal(await new FinCandles(store, "https://rujira").bruneRunePrice(at("2026-06-01T12:03:00Z")), "1.01");
    // Stored and final: asked once
    assert.equal(await new FinCandles(store, "https://rujira").bruneRunePrice(at("2026-06-01T12:01:00Z")), "1.01");
    assert.equal(get.mock.calls.length, 1);
    assert.match(String(get.mock.calls[0].arguments[0]), /^https:\/\/rujira\?query=/);
    get.mock.restore();
  });

  test("with no later candle yet the price is used but asked again on the next run", async () => {
    const get = candles([["2026-06-01T12:00:00Z", "1010000000000"]]);
    const dir = tempDir();
    assert.equal(await new FinCandles(new RecordStore(dir), "u").bruneRunePrice(at("2026-06-01T12:03:00Z")), "1.01");
    await new FinCandles(new RecordStore(dir), "u").bruneRunePrice(at("2026-06-01T12:03:00Z"));
    assert.equal(get.mock.calls.length, 2);
    get.mock.restore();
  });

  test("before the pair's first trade there is none (kept); after it, none is a gap in Rujira's data", async () => {
    const get = candles([]);
    const store = new RecordStore(tempDir());
    assert.equal(await new FinCandles(store, "u").bruneRunePrice(at("2026-01-01T00:00:00Z")), "");
    await new FinCandles(store, "u").bruneRunePrice(at("2026-01-01T00:00:00Z"));
    assert.equal(get.mock.calls.length, 1);
    await assert.rejects(
      new FinCandles(store, "u").bruneRunePrice(at("2026-06-01T12:00:00Z")),
      /no FIN candle for bRUNE in the day before/,
    );
    get.mock.restore();
  });
});

describe("a bundle's bRUNE price", () => {
  const runeAt = (usd: string) =>
    mock.method(http, "get", async (url: string) => {
      const [startTime, endTime] = [/from=(\d+)/.exec(url)![1], /to=(\d+)/.exec(url)![1]];
      return {
        data: {
          intervals: [
            url.includes("/history/rune")
              ? { startTime, endTime, runePriceUSD: usd }
              : { startTime, endTime, assetPriceUSD: "0" },
          ],
        },
      } as any;
    });
  const input = () => {
    const { usdPrices: _, ...rest } = readCaseInput("test/cases/rujira/staking-liquid-bond-brune");
    return rest;
  };
  const priced = async (inRune: string | undefined) => {
    const midgard = new MidgardService(new RecordStore(tempDir()), "midgard", "https://midgard");
    const fin = { bruneRunePrice: async () => inRune } as unknown as FinCandles;
    const prices = new PriceSource(new Map([["thorchain", midgard]]), fin);
    return { bundle: await prices.add(toBundle(input())), warnings: prices.warnings() };
  };

  test("is FIN's price in RUNE times RUNE's; RUNE's before the pair traded, counted; none when replaying", async () => {
    const get = runeAt("2");
    assert.equal((await priced("1.01")).bundle.usdPrices?.[BRUNE_PRICE_KEY], "2.02");
    const before = await priced("");
    assert.equal(before.bundle.usdPrices?.[BRUNE_PRICE_KEY], "2");
    assert.deepEqual(before.warnings, [
      "1 bRUNE prices are RUNE's: before FIN's bRUNE/RUNE pair had traded (docs/specs/prices.md)",
    ]);
    assert.equal((await priced(undefined)).bundle.usdPrices?.[BRUNE_PRICE_KEY], undefined);
    get.mock.restore();
  });

  test("a liquid bond of bRUNE carries it, once, in place of RUNE's", () => {
    const case_ = readCaseInput("test/cases/rujira/staking-liquid-bond-brune");
    const [row] = runCase({ ...case_, usdPrices: { [BRUNE_PRICE_KEY]: "2.02" } }) as any[];
    assert.equal(row.referencePricePerUnit, "2.02");
    // Without it (referencePrices 'swaps', or a replay of a run before it): RUNE's, as before
    const [before] = runCase({ ...case_, usdPrices: undefined }) as any[];
    assert.equal(before.referencePricePerUnit, case_.runePriceUsd);
  });
});
