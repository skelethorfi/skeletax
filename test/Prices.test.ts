import { describe, mock, test } from "node:test";
import assert from "node:assert/strict";
import fs from "fs-extra";
import os from "os";
import path from "path";
import { http } from "../src/sources/http.ts";
import { RecordStore, type StoreOptions } from "../src/sources/store/RecordStore.ts";
import { SnapshotManifest } from "../src/sources/store/SnapshotManifest.ts";
import { MidgardService } from "../src/sources/thorchain/MidgardService.ts";
import { priceKey, PriceSource } from "../src/sources/Prices.ts";
import { COINS, DefiLlamaService } from "../src/sources/defillama/DefiLlamaService.ts";
import { toAsset, toPositionAsset } from "../src/domain/Asset.ts";
import { readCaseExpected, readCaseInput, runCase, runCaseLayers, toBundle } from "../src/fixtures/GoldenCase.ts";
import { formatPrice } from "../src/domain/Amount.ts";
import { withReferencePrice } from "../src/export/summ/prices.ts";
import { rujiraStakeRows, rujiraTradeRows } from "../src/export/summ/rujira.ts";
import { THORCHAIN } from "../src/domain/Protocol.ts";
import { TaxConfig } from "../src/config/TaxConfig.ts";
import { Exporter } from "../src/cli/Exporter.ts";

// Answers every history request with one bucket, the one asked for; a swaps request with `swaps` swaps
const historyGet =
  (fields: (url: string) => object, swaps: number | ((url: string) => number) = 10) =>
  async (url: string) => {
    if (url.includes("/history/swaps")) {
      const count = typeof swaps === "number" ? swaps : swaps(url);
      return { data: { intervals: [], meta: { totalCount: String(count) } } } as any;
    }

    const [startTime, endTime] = [/from=(\d+)/.exec(url)![1], /to=(\d+)/.exec(url)![1]];
    return { data: { intervals: [{ startTime, endTime, ...fields(url) }] } } as any;
  };

const tempDir = () => fs.mkdtempSync(path.join(os.tmpdir(), "tc-ct-prices-"));

// THORChain's prices, from mocked URLs https://midgard/... and https://defillama/...
const priceSource = (store: RecordStore) =>
  new PriceSource(
    new Map([["thorchain", new MidgardService(store, "midgard", "https://midgard")]]),
    new DefiLlamaService(store, "https://defillama"),
  );

// DefiLlama's answer to a request for one coin: its price, or none
const coinGet = (url: string, price?: number) => {
  const [, time, id] = /historical\/(\d+)\/([^?]+)/.exec(url)!;
  return { data: { coins: price ? { [id]: { price, timestamp: Number(time) - 20 } } : {} } } as any;
};

describe("reference prices (docs/specs/prices.md)", () => {
  test("an asset is priced as RUNE, CACAO or its pool; a position is not priced from Midgard", () => {
    assert.equal(priceKey(toAsset("BTC.BTC")), "BTC.BTC");
    assert.equal(priceKey(toAsset("BTC/BTC")), "BTC.BTC");
    assert.equal(priceKey(toAsset("BTC~BTC")), "BTC.BTC");
    assert.equal(priceKey(toAsset("BTC-BTC")), "BTC.BTC");
    assert.equal(
      priceKey(toAsset("ETH.USDC-0XA0B86991C6218B36C1D19D4A2E9EB0CE3606EB48")),
      "ETH.USDC-0XA0B86991C6218B36C1D19D4A2E9EB0CE3606EB48",
    );
    assert.equal(priceKey(toAsset("THOR.RUNE")), "THOR.RUNE");
    assert.equal(priceKey(toAsset("THOR.TCY")), "THOR.TCY");
    assert.equal(priceKey(toAsset("MAYA.CACAO")), "MAYA.CACAO");
    assert.equal(priceKey(toAsset("x/ruji")), "THOR.RUJI");
    assert.equal(priceKey(toAsset("X/BRUNE")), "THOR.BRUNE");
    assert.equal(priceKey(toAsset("x/staking-x/ruji")), undefined);
    // A contract chooses the name freely: not the pool of that ticker
    assert.equal(priceKey(toAsset("X/TCY")), undefined);
    assert.equal(priceKey(toAsset("x/staking-tcy")), undefined);
    assert.equal(priceKey(toAsset("x/bow-xyk-thor.nami-btc-btc")), undefined);
    assert.equal(priceKey({ notation: "ibc/ABCDEF", kind: "native" }), undefined);
    assert.equal(priceKey(toPositionAsset("BTC.BTC")), undefined);
    assert.equal(priceKey(toPositionAsset("BTC/BTC")), undefined);
  });

  test("a pool's price is stored per bucket; an unknown pool is stored with no price and not asked again", async () => {
    const get = mock.method(http, "get", async (url: string) => {
      if (url.includes("/depths/FOO.BAR")) {
        throw Object.assign(new Error("Request failed with status code 400"), {
          response: { status: 400, data: "Bad Request: Unknown pool: FOO.BAR" },
        });
      }

      return {
        data: { intervals: [{ startTime: "1668470400", endTime: "1668470700", assetPriceUSD: "16647.47" }] },
      } as any;
    });
    const dir = tempDir();
    const run = (offline = false) =>
      new MidgardService(new RecordStore(dir, { offline }), "midgard", "https://midgard");
    const time = new Date(1668470500000);

    assert.equal((await run().getPoolPrice("BTC.BTC", time)).assetPriceUSD, "16647.47");
    assert.deepEqual(await run().getPoolPrice("FOO.BAR", time), {
      pool: "FOO.BAR",
      startTime: "1668470400",
      endTime: "1668470700",
      assetPriceUSD: "",
      final: true,
    });
    await run().getPoolPrice("FOO.BAR", time);
    assert.deepEqual(
      get.mock.calls.map((call) => call.arguments[0]),
      [
        "https://midgard/v2/history/depths/BTC.BTC?interval=5min&from=1668470400&to=1668470700",
        "https://midgard/v2/history/depths/FOO.BAR?interval=5min&from=1668470400&to=1668470700",
      ],
    );

    // Offline, a stored price is read and a missing one is an error
    assert.equal((await run(true).getPoolPrice("BTC.BTC", time)).assetPriceUSD, "16647.47");
    await assert.rejects(run(true).getPoolPrice("ETH.ETH", time), /Offline/);
    get.mock.restore();
  });

  test("a bundle gets the prices of its legs, without the ones Midgard has none for", async () => {
    const get = mock.method(http, "get", async (url: string) => {
      const [startTime, endTime] = [/from=(\d+)/.exec(url)![1], /to=(\d+)/.exec(url)![1]];
      const interval = url.includes("/history/rune")
        ? { startTime, endTime, runePriceUSD: "2.02" }
        : { startTime, endTime, assetPriceUSD: "0" };
      return { data: { intervals: [interval] } } as any;
    });
    const { usdPrices: _, ...input } = readCaseInput("test/cases/prices/lp-add-symmetric");
    const bundle = await priceSource(new RecordStore(tempDir())).add(toBundle(input));

    // RUNE has a price; BTC.BTC's '0' (no pool at that time) is no price
    assert.deepEqual(bundle.usdPrices, { "THOR.RUNE": "2.02" });
    // RUNE's price and BTC.BTC's: a pool with no price is not checked for swaps
    assert.equal(get.mock.calls.length, 2);
    get.mock.restore();
  });

  test("bRUNE, which has no pool, takes RUNE's price: once per leg, with no lookup of a THOR.BRUNE pool", async () => {
    const get = mock.method(http, "get", async (url: string) => {
      const [startTime, endTime] = [/from=(\d+)/.exec(url)![1], /to=(\d+)/.exec(url)![1]];
      return { data: { intervals: [{ startTime, endTime, runePriceUSD: "2.02" }] } } as any;
    });
    for (const name of ["rujira/fin-swap-rune-to-brune", "rujira/staking-liquid-bond-brune"]) {
      const { usdPrices: _, ...input } = readCaseInput(`test/cases/${name}`);
      const bundle = await priceSource(new RecordStore(tempDir())).add(toBundle(input));
      assert.equal(bundle.usdPrices?.["THOR.BRUNE"], "2.02", name);
      assert.ok(
        get.mock.calls.every((call) => !String(call.arguments[0]).includes("THOR.BRUNE")),
        name,
      );
      // One price: the same source and bucket as the liquid bond's own, or the bundle's alone (referencePrices 'all')
      for (const runePriceUsd of ["2.02", undefined]) {
        const rows = runCase({
          ...input,
          runePriceUsd,
          usdPrices: bundle.usdPrices,
          treatment: { referencePrices: "all" },
        }) as any[];
        assert.equal(rows.length, 1);
        assert.equal(rows[0].referencePricePerUnit, "2.02", `${name} ${runePriceUsd}`);
      }
    }
    get.mock.restore();
  });

  test("a bRUNE sale for RUNE is priced by the trade's own rate; a send and an account bond by RUNE's", () => {
    const wallet = "thor1-user-wallet-11111";
    const asset = (notation: string) => ({ notation, kind: "native" }) as any;
    const leg = (direction: string, notation: string, base: bigint) => ({
      direction,
      wallet,
      asset: asset(notation),
      amount: { base, decimals: 8 },
      role: "principal",
      basis: "observed",
    });
    const activity = (kind: string, legs: any[], prices: [string, string][]) =>
      ({
        id: "midgard/contract.T",
        protocol: "thorchain",
        kind,
        status: "success",
        time: new Date("2030-01-01T00:00:00Z"),
        legs,
        prices: prices.map(([notation, usd]) => ({ asset: asset(notation), usd, source: "midgard:history.rune" })),
        details: {},
      }) as any;

    // 100 bRUNE sold for 92 RUNE at 2: 1.84 per bRUNE, not RUNE's 2
    const sale = activity(
      "rujira.fin.trade",
      [leg("out", "X/BRUNE", 100_00000000n), leg("in", "THOR.RUNE", 92_00000000n)],
      [
        ["X/BRUNE", "2"],
        ["THOR.RUNE", "2"],
      ],
    );
    assert.equal(rujiraTradeRows(sale, THORCHAIN)[0].referencePricePerUnit, "1.84");
    // Without a price for RUNE (referencePrices 'swaps') or for what came in (a liquid bond): bRUNE's own
    const unpriced = { ...sale, prices: [sale.prices[0]] };
    assert.equal(rujiraTradeRows(unpriced, THORCHAIN)[0].referencePricePerUnit, "2");
    const bond = activity(
      "rujira.liquid.bond",
      [leg("out", "X/BRUNE", 100_00000000n), leg("in", "X/YBRUNE", 99_00000000n)],
      [["X/BRUNE", "2"]],
    );
    assert.equal(rujiraTradeRows(bond, THORCHAIN)[0].referencePricePerUnit, "2");
    // An account bond is no trade: RUNE's price through the generic rule
    const stake = activity("rujira.stake", [leg("out", "X/BRUNE", 100_00000000n)], [["X/BRUNE", "2"]]);
    assert.equal(withReferencePrice(rujiraStakeRows(stake, THORCHAIN)[0], stake).referencePricePerUnit, "2");
  });

  test("a position token has no price when one of its assets has none", () => {
    const input = readCaseInput("test/cases/prices/lp-add-symmetric");
    const rows = runCase({ ...input, usdPrices: { "BTC.BTC": input.usdPrices!["BTC.BTC"] } }) as any[];
    const priced = Object.fromEntries(
      rows.map((row) => [row.type + " " + row.baseCurrency, row.referencePricePerUnit]),
    );

    assert.deepEqual(priced, {
      "receive-lp-token ThorLP.BTC.BTC": undefined,
      "add-liquidity BTC": input.usdPrices!["BTC.BTC"],
      "add-liquidity RUNE": undefined,
    });
  });

  test("a position token of an action that is not 'success' has no price", () => {
    const input = readCaseInput("test/cases/prices/savers-withdraw");
    const rows = runCase({ ...input, data: { ...(input.data as any), status: "pending" } }) as any[];
    const token = rows.find((row) => row.type === "return-lp-token");
    const payout = rows.find((row) => row.type === "remove-liquidity");

    assert.equal(token.referencePricePerUnit, undefined);
    assert.equal(payout.referencePricePerUnit, input.usdPrices!["BTC.BTC"]);
  });

  test("'swaps' fills nothing new, even when the bundle carries prices", () => {
    const cases = {
      "prices/lp-add-symmetric": "liquidity/add-btc-rune-symmetric",
      "prices/savers-withdraw": "liquidity/withdraw-btc-savers",
      // The bRUNE sell price is RUNE's only for bRUNE: a RUJI sell does not take the RUNE price the bundle carries
      "prices/rujira-liquid-bond-ruji": "rujira/staking-liquid-bond-ruji",
    };

    for (const [priced, plain] of Object.entries(cases)) {
      const input = readCaseInput(`test/cases/${priced}`);
      assert.deepEqual(
        runCase({ ...input, treatment: { referencePrices: "swaps" } }),
        readCaseExpected(`test/cases/${plain}`),
      );
      // With no treatment, the default fills them
      assert.deepEqual(runCase({ ...input, treatment: undefined }), readCaseExpected(`test/cases/${priced}`));
    }
  });

  test("an open bucket is fetched again on the next run; CACAO comes from Maya's own history", async () => {
    const now = Math.floor(Date.now() / 1000 / 300) * 300;
    const get = mock.method(
      http,
      "get",
      historyGet((url) => (url.includes("/cacao") ? { cacaoPriceUSD: "0.1" } : { assetPriceUSD: "5" })),
    );
    const dir = tempDir();
    const run = (source: string) => new MidgardService(new RecordStore(dir), source, "https://midgard");
    const open = new Date(now * 1000);

    assert.equal((await run("midgard").getPoolPrice("BTC.BTC", open)).final, false);
    await run("midgard").getPoolPrice("BTC.BTC", open);
    assert.equal((await run("maya-midgard").getCacaoPrice(new Date(1690000300000))).cacaoPriceUSD, "0.1");
    assert.deepEqual(
      get.mock.calls.map((call) => call.arguments[0]),
      [
        `https://midgard/v2/history/depths/BTC.BTC?interval=5min&from=${now}&to=${now + 300}`,
        `https://midgard/v2/history/depths/BTC.BTC?interval=5min&from=${now}&to=${now + 300}`,
        "https://midgard/v2/history/cacao?interval=5min&from=1690000200&to=1690000500",
      ],
    );
    get.mock.restore();
  });

  test("a run prices only bundles that can give rows: inside its periods, one listing per action", async () => {
    const dir = tempDir();
    const config = path.join(dir, "config.toml");
    // No referencePrices: the default, "all"
    fs.writeFileSync(config, 'fromDate = "2024-07-01"\ntoDate = "2025-06-30"\nfrequency = "yearly"\nwallets = []\n');
    const get = mock.method(
      http,
      "get",
      historyGet((url) => (url.includes("/history/rune") ? { runePriceUSD: "2" } : { assetPriceUSD: "100000" })),
    );
    const inside = toBundle(readCaseInput("test/cases/liquidity/add-btc-rune-symmetric"));
    const before = toBundle(readCaseInput("test/cases/liquidity/add-btc-savers"));
    const again = { ...inside, wallet: "bc1-another-listing" };
    const bundles = await new Exporter(config, { today: new Date("2026-10-30T00:00:00Z") }).withPrices([
      inside,
      before,
      again,
    ]);

    assert.deepEqual(bundles[0].usdPrices, { "BTC.BTC": "100000", "THOR.RUNE": "2" });
    assert.equal(bundles[1].usdPrices, undefined);
    assert.equal(bundles[2].usdPrices, undefined);
    // BTC.BTC's price and its swaps before and after, and RUNE's price
    assert.equal(get.mock.calls.length, 4);
    get.mock.restore();
  });

  test("a liquidity auction inside the periods has its deposits priced, whatever their date; a send beside them is not", async () => {
    const dir = tempDir();
    const config = path.join(dir, "config.toml");
    fs.writeFileSync(
      config,
      'fromDate = "2023-04-01"\ntoDate = "2023-06-30"\nfrequency = "none"\n' +
        'protocols = ["thorchain", "maya"]\nwallets = []\n',
    );
    const get = mock.method(
      http,
      "get",
      historyGet((url) =>
        url.includes("/history/rune")
          ? { runePriceUSD: "2" }
          : url.includes("/history/cacao")
            ? { cacaoPriceUSD: "0.1" }
            : { assetPriceUSD: "2" },
      ),
    );
    const { inbounds, inboundUsdPrices, ...input } = readCaseInput("test/cases/maya/liquidity-auction-rune");
    const { usdPrices, ...auction } = toBundle(input);
    const deposits = inbounds!.map((data) => ({ ...auction, protocol: "thorchain" as const, data }));
    const other = structuredClone(deposits[0]);
    (other.data as any).in[0].txID = "AB".repeat(32);
    (other.data as any).metadata.send.memo = "";
    const exporter = new Exporter(config, { today: new Date("2026-10-30T00:00:00Z") });
    const bundles = await exporter.withPrices([auction, ...deposits, other]);
    get.mock.restore();

    assert.deepEqual(
      bundles.slice(1).map((bundle) => bundle.usdPrices),
      [{ "THOR.RUNE": "2" }, { "THOR.RUNE": "2" }, undefined],
    );
    assert.equal(bundles[0].usdPrices?.["MAYA.CACAO"], "0.1");
  });

  test("a replay of a run from before the deposits outside its periods were priced leaves them without", async () => {
    const dir = tempDir();
    const config = path.join(dir, "config.toml");
    const today = new Date("2026-10-30T00:00:00Z");
    fs.writeFileSync(
      config,
      'fromDate = "2023-04-01"\ntoDate = "2023-06-30"\nfrequency = "none"\n' +
        'protocols = ["thorchain", "maya"]\nwallets = []\n',
    );
    const get = mock.method(
      http,
      "get",
      historyGet((url) => (url.includes("/history/rune") ? { runePriceUSD: "2" } : { cacaoPriceUSD: "0.1" })),
    );
    const { inbounds, inboundUsdPrices, ...input } = readCaseInput("test/cases/maya/liquidity-auction-rune");
    const { usdPrices, ...auction } = toBundle(input);
    const deposits = inbounds!.map((data) => ({ ...auction, protocol: "thorchain" as const, data }));
    const earlier = new Exporter(config, { today });
    const [priced] = await earlier.withPrices([auction]);
    get.mock.restore();
    const replayed = path.join(dir, "snapshots.json");
    earlier.snapshots.write(dir);

    const replay = new Exporter(config, { replay: replayed, today });
    assert.deepEqual(await replay.withPrices([auction, ...deposits]), [priced, ...deposits]);
  });

  test("a run with referencePrices = 'swaps' fetches no price", async () => {
    const dir = tempDir();
    const config = path.join(dir, "config.toml");
    fs.writeFileSync(
      config,
      'fromDate = "2024-07-01"\ntoDate = "2025-06-30"\nfrequency = "yearly"\nreferencePrices = "swaps"\nwallets = []\n',
    );
    const get = mock.method(
      http,
      "get",
      historyGet(() => ({ assetPriceUSD: "1" })),
    );
    const inside = toBundle(readCaseInput("test/cases/liquidity/add-btc-rune-symmetric"));
    const bundles = await new Exporter(config, { today: new Date("2026-10-30T00:00:00Z") }).withPrices([inside]);

    assert.deepEqual(bundles, [inside]);
    assert.equal(get.mock.calls.length, 0);
    get.mock.restore();
  });

  test("an offline run whose store has no prices says how to fix it", async () => {
    const dir = tempDir();
    const config = path.join(dir, "config.toml");
    fs.writeFileSync(config, 'fromDate = "2024-07-01"\ntoDate = "2025-06-30"\nfrequency = "yearly"\nwallets = []\n');
    const inside = toBundle(readCaseInput("test/cases/liquidity/add-btc-rune-symmetric"));
    const exporter = new Exporter(config, { offline: true, today: new Date("2026-10-30T00:00:00Z") });

    await assert.rejects(exporter.withPrices([inside]), (error: Error) => {
      assert.equal(error.name, "StoreMissError");
      assert.match(error.message, /^Offline: nothing stored for midgard-/);
      assert.match(error.message, /run without --offline to fetch it, or set referencePrices = "swaps"/);
      assert.match(error.stack ?? "", /run without --offline/);
      return true;
    });

    // A replay of a run that read no prices: the run, not the store, lacks them
    const replayed = path.join(dir, "snapshots.json");
    fs.writeJSONSync(replayed, { layout: 3, records: [], lists: [] });
    const replay = new Exporter(config, { replay: replayed, today: new Date("2026-10-30T00:00:00Z") });
    await assert.rejects(replay.withPrices([inside]), (error: Error) => {
      assert.match(
        error.message,
        / in the replayed run\. The replayed run has no reference price for this: set referencePrices = "swaps"/,
      );
      assert.match(error.stack ?? "", /in the replayed run\. The replayed run has no reference price/);
      assert.doesNotMatch(error.message, /--offline/);
      return true;
    });
  });

  test("a pool not swapped in the day before the bucket or the day after has a frozen price: its coin's dated market price, or none", async () => {
    const input = readCaseInput("test/cases/prices/lp-add-symmetric");
    // The bucket starts at 1738158600: the day before ends there, the day after starts there
    const before = "https://midgard/v2/history/swaps?pool=BTC.BTC&from=1738072200&to=1738158600";
    const after = "https://midgard/v2/history/swaps?pool=BTC.BTC&from=1738158600&to=1738245000";
    const asked: string[] = [];
    const priced = async (swapsBefore: number, swapsAfter: number, marketPrice?: number) => {
      const midgardGet = historyGet(
        (url) => (url.includes("/history/rune") ? { runePriceUSD: "2" } : { assetPriceUSD: "100000" }),
        (url) => (url === before ? swapsBefore : url === after ? swapsAfter : NaN),
      );
      const get = mock.method(http, "get", async (url: string) => {
        if (url.startsWith("https://defillama/")) {
          asked.push(url);
          return coinGet(url, marketPrice);
        }

        return midgardGet(url);
      });
      const bundle = await priceSource(new RecordStore(tempDir())).add(toBundle(input));
      get.mock.restore();
      return { usdPrices: bundle.usdPrices, frozenPools: bundle.frozenPools };
    };
    const none = { usdPrices: { "THOR.RUNE": "2" }, frozenPools: undefined };
    const market = { usdPrices: { "BTC.BTC": "50000", "THOR.RUNE": "2" }, frozenPools: ["BTC.BTC"] };

    // RUNE is not checked: its price comes from the deepest USD pools
    assert.deepEqual(await priced(0, 0, 50000), market);
    assert.deepEqual(await priced(0, 0), none);
    // A halt's first day: swaps before it, none after
    assert.deepEqual(await priced(5, 0, 50000), market);
    assert.deepEqual(await priced(5, 0), none);
    // Late in a long halt: none before
    assert.deepEqual(await priced(0, 5, 50000), market);
    // The market price at the end of the bucket, as the pool's
    assert.deepEqual(
      [...new Set(asked)],
      ["https://defillama/prices/historical/1738158900/coingecko:bitcoin?searchWidth=4h"],
    );

    // A pool that was swapped keeps its own price: no market price is asked for
    const calls = asked.length;
    assert.deepEqual(await priced(1, 1, 50000), {
      usdPrices: { "BTC.BTC": "100000", "THOR.RUNE": "2" },
      frozenPools: undefined,
    });
    assert.equal(asked.length, calls);

    // The LP token of an add to a frozen pool: what went in at the market price, or no price without one
    const token = async (marketPrice?: number) => {
      const rows = runCase({ ...input, ...(await priced(5, 0, marketPrice)) }) as any[];
      return rows.find((row) => row.type === "receive-lp-token");
    };
    // A plain decimal, however small
    assert.equal((await priced(5, 0, 0.00000012)).usdPrices!["BTC.BTC"], "0.00000012");
    // (0.00027 BTC at 50000 + 13.5713431 RUNE at 2) / 9.04731548 units
    assert.equal(Number((await token(50000)).referencePricePerUnit).toFixed(6), "4.492237");
    assert.equal((await token()).referencePricePerUnit, undefined);
  });

  test("a frozen pool's price names its source; a frozen token pool, which has no coin, has none", async () => {
    const store = new RecordStore(tempDir());
    const input = readCaseInput("test/cases/prices/lp-withdraw-halted-pool-ust");
    const { activities } = runCaseLayers(input);
    assert.deepEqual(
      activities.flatMap((activity) => activity.prices.map(({ asset, source }) => [asset.notation, source])),
      [
        ["THOR.RUNE", "midgard:history.rune"],
        ["TERRA.UST", "defillama:prices.historical"],
      ],
    );

    const get = mock.method(http, "get", async (url: string) => coinGet(url, 1));
    const service = new DefiLlamaService(store, "https://defillama");
    assert.equal(await service.getPoolCoinPrice("ETH.USDC-0XA0B86991C6218B36C1D19D4A2E9EB0CE3606EB48", 1), undefined);
    assert.equal(get.mock.calls.length, 0);
    get.mock.restore();
  });

  // A wrong id would price a pool as another coin: each was checked against DefiLlama's answer. Terra's are the
  // original chain's, not terra-luna-2 (LUNA since May 2022).
  test("the coin of each pool", () => {
    assert.deepEqual(COINS, {
      "ADA.ADA": "cardano",
      "ARB.ETH": "ethereum",
      "AVAX.AVAX": "avalanche-2",
      "BASE.ETH": "ethereum",
      "BCH.BCH": "bitcoin-cash",
      "BNB.BNB": "binancecoin",
      "BSC.BNB": "binancecoin",
      "BTC.BTC": "bitcoin",
      "DASH.DASH": "dash",
      "DOGE.DOGE": "dogecoin",
      "ETH.ETH": "ethereum",
      "GAIA.ATOM": "cosmos",
      "KUJI.KUJI": "kujira",
      "LTC.LTC": "litecoin",
      "SOL.SOL": "solana",
      "TERRA.LUNA": "terra-luna",
      "TERRA.UST": "terrausd",
      "TRON.TRX": "tron",
      "XRD.XRD": "radix",
      "XRP.XRP": "ripple",
      "ZEC.ZEC": "zcash",
    });
  });

  test("a dated price later answered with none is used, and not fetched again once that answer is final", async (t) => {
    const time = 1893456000;
    t.mock.timers.enable({ apis: ["Date"], now: (time + 3600) * 1000 });
    const log = t.mock.method(console, "log", () => {});
    const dir = tempDir();
    const price = (options: StoreOptions = {}) =>
      new DefiLlamaService(new RecordStore(dir, options), "https://defillama").getPoolCoinPrice("BTC.BTC", time);
    let answer: number | undefined = 50000;
    const get = t.mock.method(http, "get", async (url: string) => coinGet(url, answer));

    assert.equal(await price(), 50000);
    answer = undefined;
    // None, but a nearer price can still come: asked again
    assert.equal(await price(), 50000);
    assert.match(log.mock.calls[0].arguments[0], /less in it \(pruned, or no price\)/);
    t.mock.timers.setTime((time + 5 * 3600) * 1000);
    assert.equal(await price(), 50000);
    assert.equal(get.mock.calls.length, 3);

    // None for good
    assert.equal(await price(), 50000);
    assert.equal(await price({ fetch: "stuck" }), 50000);
    assert.equal(get.mock.calls.length, 3);
    assert.equal(await price({ fetch: "all" }), 50000);
    assert.equal(get.mock.calls.length, 4);
  });

  test("a coin's dated price is a store record: none is stored too, and fetched again until its window has passed", async () => {
    const dir = tempDir();
    const service = (options: StoreOptions = {}) =>
      new DefiLlamaService(new RecordStore(dir, options), "https://defillama");
    const get = mock.method(http, "get", async (url: string) =>
      coinGet(url, url.includes(":terra-luna?") ? 0.0000001234 : undefined),
    );
    const past = 1893456000 - 10 * 365 * 86400;

    assert.equal(await service().getPoolCoinPrice("TERRA.LUNA", past), 0.0000001234);
    assert.equal(await service().getPoolCoinPrice("TERRA.UST", past), undefined);
    await service().getPoolCoinPrice("TERRA.LUNA", past);
    await service().getPoolCoinPrice("TERRA.UST", past);
    assert.equal(get.mock.calls.length, 2);
    assert.equal(await service({ offline: true }).getPoolCoinPrice("TERRA.LUNA", past), 0.0000001234);
    await assert.rejects(service({ offline: true }).getPoolCoinPrice("BTC.BTC", past), /Offline: nothing stored/);

    const now = Math.floor(Date.now() / 1000);
    await service().getPoolCoinPrice("TERRA.LUNA", now);
    await service().getPoolCoinPrice("TERRA.LUNA", now);
    assert.equal(get.mock.calls.length, 4);
    get.mock.restore();

    // A price once stored is kept over a later answer with none; a price that comes later is used
    const later = mock.method(http, "get", async (url: string) =>
      coinGet(url, url.includes(":terrausd?") ? 0.5 : undefined),
    );
    assert.equal(await service({ fetch: "all" }).getPoolCoinPrice("TERRA.LUNA", past), 0.0000001234);
    assert.equal(await service({ fetch: "all" }).getPoolCoinPrice("TERRA.UST", past), 0.5);
    assert.equal(later.mock.calls.length, 2);
    assert.equal(await service({ offline: true }).getPoolCoinPrice("TERRA.LUNA", past), 0.0000001234);
    assert.equal(await service({ offline: true }).getPoolCoinPrice("TERRA.UST", past), 0.5);
    later.mock.restore();

    // An answer that is not a price list stops the run
    const empty = mock.method(http, "get", async () => ({ data: "" }) as any);
    await assert.rejects(service().getPoolCoinPrice("BTC.BTC", past), /no coins in the answer for bitcoin/);
    empty.mock.restore();
  });

  test("replaying a run from before dated prices leaves a frozen pool's price blank, as that run did", async () => {
    const dir = tempDir();
    const get = mock.method(http, "get", async (url: string) => coinGet(url, 1));
    const manifest = new SnapshotManifest();
    const service = (options: StoreOptions = {}) =>
      new DefiLlamaService(new RecordStore(dir, options), "https://defillama");

    assert.equal(
      await service({ replay: new SnapshotManifest() }).getPoolCoinPrice("TERRA.UST", 1500000000),
      undefined,
    );
    await service({ manifest }).getPoolCoinPrice("TERRA.UST", 1500000000);
    assert.equal(await service({ replay: manifest }).getPoolCoinPrice("TERRA.UST", 1500000000), 1);
    // A run that did read such prices must hold every one it needs
    await assert.rejects(service({ replay: manifest }).getPoolCoinPrice("BTC.BTC", 1500000000), /in the replayed run/);
    get.mock.restore();
  });

  test("an action of the last 24 hours is judged on the day before until the day after has ended", async () => {
    const input = readCaseInput("test/cases/prices/lp-add-symmetric");
    // The same add, an hour ago
    const hourAgo = Date.now() - 60 * 60 * 1000;
    const recent = { ...input, data: { ...(input.data as any), date: `${hourAgo}000000` } };
    const priced = async (swapsBefore: number) => {
      const get = mock.method(
        http,
        "get",
        historyGet(
          (url) => (url.includes("/history/rune") ? { runePriceUSD: "2" } : { assetPriceUSD: "100000" }),
          (url) => (Number(/to=(\d+)/.exec(url)![1]) * 1000 <= hourAgo ? swapsBefore : 0),
        ),
      );
      const coin = mock.method(DefiLlamaService.prototype, "getPoolCoinPrice", async () => undefined);
      const bundle = await priceSource(new RecordStore(tempDir())).add(toBundle(recent));
      get.mock.restore();
      coin.mock.restore();
      return bundle.usdPrices;
    };

    // No swap yet since the bucket: not frozen while the day after is still open
    assert.deepEqual(await priced(5), { "BTC.BTC": "100000", "THOR.RUNE": "2" });
    assert.deepEqual(await priced(0), { "THOR.RUNE": "2" });
  });

  test("swap counts are a store record per protocol: fetched again until the day after has ended", async () => {
    const now = Math.floor(Date.now() / 1000 / 300) * 300;
    const get = mock.method(
      http,
      "get",
      historyGet(() => ({}), 3),
    );
    const dir = tempDir();
    const run = (source: string, offline = false) =>
      new MidgardService(new RecordStore(dir, { offline }), source, "https://midgard");
    const past = new Date(1715998300000);

    assert.deepEqual(await run("maya-midgard").getPoolSwaps("BTC.BTC", past), {
      pool: "BTC.BTC",
      startTime: "1715998200",
      before: "3",
      after: "3",
      final: true,
    });
    // Stored under the protocol's own source: Maya's count is not THORChain's
    assert.equal((await run("maya-midgard", true).getPoolSwaps("BTC.BTC", past)).after, "3");
    await assert.rejects(run("midgard", true).getPoolSwaps("BTC.BTC", past), /Offline/);

    // The day after a recent bucket has not ended: not final, fetched again on the next run
    assert.equal((await run("midgard").getPoolSwaps("BTC.BTC", new Date(now * 1000))).final, false);
    const calls = get.mock.calls.length;
    await run("midgard").getPoolSwaps("BTC.BTC", new Date(now * 1000));
    assert.equal(get.mock.calls.length, calls + 2);
    get.mock.restore();

    // No count in the answer stops the run
    const empty = mock.method(http, "get", async () => ({ data: {} }) as any);
    await assert.rejects(run("midgard").getPoolSwaps("ETH.ETH", past), /no swap count for ETH.ETH/);
    empty.mock.restore();
  });

  test("an open window is fetched again however old its action: it is never stuck", async () => {
    const now = Math.floor(Date.now() / 1000 / 300) * 300;
    const get = mock.method(
      http,
      "get",
      historyGet(() => ({ assetPriceUSD: "5" }), 3),
    );
    const dir = tempDir();
    // The next run is 40 days later: past pendingStuckDays, after which a pending THORNode tx is not fetched again
    const later = new Date(Date.now() + 40 * 86400_000);
    const run = (today?: Date) =>
      new MidgardService(new RecordStore(dir, { pendingStuckDays: 30, today }), "midgard", "https://midgard");
    const open = new Date(now * 1000);

    assert.equal((await run().getPoolSwaps("BTC.BTC", open)).final, false);
    assert.equal((await run().getPoolPrice("BTC.BTC", open)).final, false);
    const calls = get.mock.calls.length;
    await run(later).getPoolSwaps("BTC.BTC", open);
    await run(later).getPoolPrice("BTC.BTC", open);
    // Two swap counts and one price
    assert.equal(get.mock.calls.length, calls + 3);
    get.mock.restore();
  });

  test("a derived price is a plain decimal", () => {
    assert.equal(formatPrice(1.2345678901234567), "1.23456789012346");
    assert.equal(formatPrice(12345.678901234567), "12345.6789012346");
    assert.equal(formatPrice(0.0000012345), "0.0000012345");
    assert.equal(formatPrice(12), "12");
  });

  test("the config takes 'swaps' or 'all'; 'all' is the default", () => {
    const today = new Date("2026-10-30T00:00:00Z");
    const config = { fromDate: "2025-07-01", frequency: "none" as const, wallets: [] };
    assert.equal(TaxConfig.applyDefaults({ ...config, referencePrices: "all" }, today).referencePrices, "all");
    assert.equal(TaxConfig.applyDefaults({ ...config, referencePrices: "swaps" }, today).referencePrices, "swaps");
    // The default: reference prices on every row
    assert.equal(TaxConfig.applyDefaults(config, today).referencePrices, "all");
    assert.throws(
      () => TaxConfig.applyDefaults({ ...config, referencePrices: "every" as any }, today),
      /referencePrices must be "swaps" or "all"/,
    );
  });
});
