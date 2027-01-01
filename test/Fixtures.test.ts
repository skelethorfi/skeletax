import { describe, test } from "node:test";
import assert from "node:assert/strict";
import fs from "fs-extra";
import os from "os";
import path from "path";
import {
  Anonymiser,
  anonymiseCase,
  caseHeight,
  FIXED_HEIGHT,
  findSurvivors,
  RANK_STEP,
  heightCutoffs,
  trimTcyClaim,
} from "../src/fixtures/Anonymise.ts";
import { MAYA, THORCHAIN } from "../src/domain/Protocol.ts";
import { inboundCoin, leavesListed } from "../src/interpret/midgard/affiliate.ts";
import { affiliateBps } from "../src/sources/thorchain/MidgardUtils.ts";
import { PrivateData } from "../src/fixtures/PrivateData.ts";
import { describeShape, getActionIds, getActionShape, sameShape } from "../src/fixtures/Shape.ts";
import {
  findCaseDirs,
  type GoldenCaseInput,
  readCaseInput,
  runCase,
  runCaseLayers,
} from "../src/fixtures/GoldenCase.ts";

const TXID = "1234567890ABCDEF1234567890ABCDEF1234567890ABCDEF1234567890ABCDEF";
const THOR = "thor1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq";
const BTC = "bc1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq";

const swap = (overrides: any = {}) => ({
  date: "1700000000000000000",
  height: "1",
  status: "success",
  type: "swap",
  pools: ["BTC.BTC"],
  in: [{ address: BTC, txID: TXID, coins: [{ asset: "BTC.BTC", amount: "100000000" }] }],
  out: [{ address: THOR, txID: "", coins: [{ asset: "THOR.RUNE", amount: "5000000000" }] }],
  metadata: {
    swap: {
      txType: "swap",
      memo: `=:THOR.RUNE:${THOR}`,
      liquidityFee: "1000",
      networkFees: [{ asset: "THOR.RUNE", amount: "2000000" }],
    },
  },
  ...overrides,
});

describe("PrivateData", () => {
  test("loads addresses, txids and denylist entries from a private folder", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tc-ct-private-"));
    fs.outputFileSync(path.join(dir, "a.toml"), `address = "${THOR}"\n`);
    fs.outputJsonSync(path.join(dir, "cache/x.json"), { txID: TXID.toLowerCase(), zero: "0".repeat(64) });
    fs.outputFileSync(path.join(dir, "private-denylist.txt"), "# note\nsecret-label\n");

    const data = PrivateData.load(dir);

    assert.equal(data.isPrivate(THOR.toUpperCase()), true);
    assert.equal(data.isPrivate(TXID), true);
    assert.equal(data.isPrivate("0".repeat(64)), false);
    assert.equal(data.findIn(`hello secret-label ${TXID}`).length, 2);
  });

  test("is empty when the private folder does not exist", () => {
    assert.equal(PrivateData.load("/nonexistent/tc-ct").patterns.size, 0);
  });
});

describe("Shape", () => {
  test("same type, subtype and assets have the same shape regardless of addresses and amounts", () => {
    const other = swap({ in: [{ address: "bc1qother", txID: "X", coins: [{ asset: "BTC.BTC", amount: "1" }] }] });

    assert.equal(sameShape(getActionShape(swap() as any), getActionShape(other as any)), true);
  });

  test("contract shape includes the contract type and the denoms in funds", () => {
    const bond = (funds: string) => ({
      type: "contract",
      status: "success",
      in: [{ coins: [] }],
      out: [{ coins: [] }],
      metadata: { contract: { contractType: "wasm-rujira-staking/liquid.bond", funds } },
    });

    assert.partialDeepStrictEqual(getActionShape(bond("100x/ruji") as any), {
      subtype: "wasm-rujira-staking/liquid.bond",
      funds: ["x/ruji"],
    });
    assert.equal(sameShape(getActionShape(bond("100x/ruji") as any), getActionShape(bond("5x/ruji") as any)), true);
    assert.equal(sameShape(getActionShape(bond("100x/ruji") as any), getActionShape(bond("5rune") as any)), false);
  });

  test("a protocol-initiated swap is a different shape from a user swap", () => {
    const preferred = swap({ metadata: { swap: { txType: "swap", memo: "MAYA-PREFERRED-ASSET-dx" } } });
    const shortForm = swap({ metadata: { swap: { txType: "swap", memo: `s:THOR.RUNE:${THOR}` } } });

    assert.equal(getActionShape(preferred as any).memoAction, "maya-preferred-asset");
    assert.equal(sameShape(getActionShape(swap() as any), getActionShape(preferred as any)), false);
    assert.equal(sameShape(getActionShape(swap() as any), getActionShape(shortForm as any)), true);
  });

  test("different assets or subtype are a different shape", () => {
    const eth = swap({ in: [{ address: "0x1", txID: "X", coins: [{ asset: "ETH.ETH", amount: "1" }] }] });
    const loan = swap({ metadata: { swap: { txType: "loanOpen" } } });

    assert.equal(sameShape(getActionShape(swap() as any), getActionShape(eth as any)), false);
    assert.equal(sameShape(getActionShape(swap() as any), getActionShape(loan as any)), false);
  });

  test("a memo's refund address is part of the shape: to the sender or to another address", () => {
    const withRefund = (refund: string) =>
      swap({ metadata: { swap: { txType: "swap", memo: `=:THOR.RUNE:${THOR}/${refund}:0` } } });
    const toSender = getActionShape(withRefund(BTC.toUpperCase()) as any);
    const toOther = getActionShape(withRefund("bc1qotherwallet") as any);

    assert.equal(getActionShape(swap() as any).refundAddress, undefined);
    assert.equal(toSender.refundAddress, "sender");
    assert.equal(toOther.refundAddress, "other");
    assert.equal(sameShape(getActionShape(swap() as any), toSender), false);
    assert.equal(sameShape(toSender, toOther), false);
    assert.equal(sameShape(toOther, getActionShape(withRefund("bc1qanother") as any)), true);
    assert.match(describeShape(toOther), /with a refund address \(another address\)$/);
  });
});

describe("getActionIds", () => {
  test("collects addresses and THORNames that appear only in a memo", () => {
    const action = swap({
      metadata: { swap: { txType: "swap", memo: `=:THOR.RUNE:${THOR}/bc1qrefundwallet:0/1/0:myname:15` } },
    });
    const ids = getActionIds(action as any);

    assert.ok(ids.includes(BTC) && ids.includes(TXID) && ids.includes(THOR));
    assert.ok(ids.includes("bc1qrefundwallet"));
    assert.ok(ids.includes("myname"));
    assert.equal(
      ids.some((id) => new PrivateData(["BC1QREFUNDWALLET"]).isPrivate(id)),
      true,
    );
  });
});

describe("Anonymiser", () => {
  const anon = new Anonymiser().anonymise(swap());
  const text = JSON.stringify(anon);

  test("replaces addresses and txids everywhere, including inside memos", () => {
    assert.ok(!text.includes(THOR));
    assert.ok(!text.includes(BTC));
    assert.ok(!text.includes(TXID));
    assert.equal(anon.in[0].address, "bc1-anon-wallet-1");
    assert.equal(anon.out[0].address, "thor1-anon-wallet-2");
    assert.equal(anon.metadata.swap.memo, "=:THOR.RUNE:thor1-anon-wallet-2");
  });

  test("fixes an EVM receipt's block, ranks its fee as one amount, and keeps its hash matching the txid", () => {
    // Fee 0x7a12 × 0x2540be400 wei = 0.0003125 ETH: between the 0.0001 and 1 amounts
    const input = {
      data: { in: [{ txID: TXID.toUpperCase(), coins: [{ amount: "100000000" }] }], fees: ["10000"] },
      evmReceipts: [
        {
          chain: "ETH",
          transactionHash: `0x${TXID.toLowerCase()}`,
          blockNumber: "0xabc123",
          status: "0x1",
          gasUsed: "0x7a12",
          effectiveGasPrice: "0x2540be400",
          l1Fee: "0x0",
        },
      ],
    };
    const out = new Anonymiser().anonymise(input);
    const receipt = out.evmReceipts[0];
    const fee = (receipt: any) => BigInt(receipt.gasUsed) * BigInt(receipt.effectiveGasPrice);
    const toWei = (baseUnits: string) => BigInt(baseUnits) * 10n ** 10n;

    assert.equal(receipt.blockNumber, `0x${BigInt(FIXED_HEIGHT).toString(16)}`);
    assert.equal(receipt.status, "0x1");
    assert.equal(receipt.l1Fee, undefined);
    assert.ok(
      fee(receipt) > toWei(out.data.fees[0]) && fee(receipt) < toWei(out.data.in[0].coins[0].amount),
      "ranked among the amounts",
    );
    assert.equal(receipt.transactionHash.toLowerCase(), `0x${out.data.in[0].txID.toLowerCase()}`);
  });

  test("maps the same value to the same placeholder", () => {
    const again = new Anonymiser().anonymise({ a: THOR, b: THOR.toUpperCase(), t1: TXID, t2: TXID.toLowerCase() });

    assert.equal(again.a, again.b);
    assert.equal(again.t1, again.t2);
    assert.match(again.t1, /^[0-9A-F]{64}$/);
  });

  test("ranks amounts and sets every date and, by default, every block height to one fixed value", () => {
    assert.ok(BigInt(anon.in[0].coins[0].amount) > BigInt(anon.metadata.swap.networkFees[0].amount));
    assert.equal(BigInt(anon.metadata.swap.networkFees[0].amount) % 1_000_000_000n, 0n);
    // A real date or height would point straight at the original block
    assert.equal(anon.date, "1609419600000000000");
    assert.equal(anon.height, FIXED_HEIGHT);
  });

  test("ranks contract funds and attribute amounts", () => {
    const contract = new Anonymiser().anonymise({
      funds: "100x/ruji,20rune",
      attributes: { amount: "100", shares: "80", owner: THOR },
    });

    assert.deepEqual(contract, {
      funds: "3000000000x/ruji,1000000000rune",
      attributes: { amount: "3000000000", shares: "2000000000", owner: "thor1-anon-wallet-1" },
    });
  });

  test("ranks Cosmos event amounts and keeps contract addresses", () => {
    const contract = "thor13g83nn5ef4qzqeafp0508dnvkvm0zqr3sj7eefcn5umu65gqluusrml5cr";
    const event = new Anonymiser().anonymise({
      type: "transfer",
      attributes: [
        { key: "recipient", value: contract },
        { key: "sender", value: THOR },
        { key: "amount", value: "100x/ruji" },
      ],
    });

    assert.deepEqual(event.attributes, [
      { key: "recipient", value: contract },
      { key: "sender", value: "thor1-anon-wallet-1" },
      { key: "amount", value: "1000000000x/ruji" },
    ]);
  });

  test("fixes every height, time and price, and replaces affiliates", () => {
    const out = new Anonymiser().anonymise({
      height: "12345678",
      metadata: {
        swap: {
          affiliateAddress: "xx/yy",
          memo: `=:ETH.ETH:${THOR}:1000/1/0:xx/yy:15/25`,
          inPriceUSD: "1.5",
          streamingSwapMeta: { lastHeight: "12345681" },
        },
      },
      stages: { inbound_finalised: { completed: true }, outbound_signed: { scheduled_outbound_height: 12345690 } },
      timestamp: "2025-08-16T22:34:43Z",
      distribution: { date: "1700000000" },
      usdPrices: { "BTC.BTC": "16647.47", "THOR.RUNE": "1.19" },
      inboundUsdPrices: [{ "THOR.RUNE": "1.45" }, {}],
      frozenPools: ["BTC.BTC"],
    });

    assert.equal(out.height, FIXED_HEIGHT);
    assert.equal(out.metadata.swap.streamingSwapMeta.lastHeight, FIXED_HEIGHT);
    assert.equal(out.stages.outbound_signed.scheduled_outbound_height, Number(FIXED_HEIGHT));
    assert.equal(out.metadata.swap.affiliateAddress, "name1/name2");
    // Amounts ranked: 1 < 1000; the affiliates' fees among themselves, in bps: 15 < 25
    assert.equal(out.metadata.swap.memo, "=:ETH.ETH:thor1-anon-wallet-1:2000000000/1000000000/0:name1/name2:10/20");
    assert.equal(
      new Anonymiser().anonymise({ memo: "=:ETH.ETH:x:1000:t:10:20:ab:12345678901234567890123" }).memo,
      // Field 5 is the affiliate's fee
      "=:ETH.ETH:name1:2000000000:name2:10:1000000000:name3:3000000000",
    );
    assert.equal(out.metadata.swap.inPriceUSD, "1");
    assert.deepEqual(out.usdPrices, { "BTC.BTC": "1", "THOR.RUNE": "1" });
    assert.deepEqual(out.inboundUsdPrices, [{ "THOR.RUNE": "1" }, {}]);
    assert.deepEqual(out.frozenPools, ["BTC.BTC"]);
    assert.equal(out.timestamp, "2020-12-31T13:00:00Z");
    assert.equal(out.distribution.date, "1609419600");
    assert.equal(new Anonymiser().anonymise({ timestamp: 1714000000000 }).timestamp, 1609419600000);
  });

  test("replaces every amount by its rank: equal amounts stay equal and order is kept, nothing else", () => {
    const out = new Anonymiser().anonymise({
      a: "500",
      b: "100",
      c: "500",
      zero: "0",
      negative: "-100",
      price: "1.25",
      other: "0.5",
      funds: "100x/ruji,20rune",
      memo: "=:ETH.ETH:x:500/1/0",
    });

    // 1 (the memo's streaming interval) < 20 < 100 < 500
    assert.deepEqual(out, {
      a: "4000000000",
      b: "3000000000",
      c: "4000000000",
      zero: "0",
      negative: "-3000000000",
      price: "20.5",
      other: "10.5",
      funds: "3000000000x/ruji,2000000000rune",
      memo: "=:ETH.ETH:name1:4000000000/1000000000/0",
    });
  });

  test("finds what survives anonymising and is not already public", () => {
    const original = { memo: "=:ETH.ETH:secretname:1000", note: "Rarely", pool: "BTC.BTC" };

    assert.deepEqual(
      findSurvivors(
        original,
        { memo: "=:ETH.ETH:name1:1000000000", note: "Rarely", pool: "BTC.BTC" },
        new Set(["btc"]),
      ),
      ["rarely"],
    );
    assert.deepEqual(findSurvivors(original, new Anonymiser().anonymise(original), new Set()), ["rarely"]);
  });

  test("replaces signatures, account sequences, fee coins, refund reasons and JSON inside strings", () => {
    const signature = "MEUCIQD8mY0mQ0b3a5xq1yJt2w7vE9r5mP3+ZkLx1u7QpWlqAiBq/Zx9w==";
    const out = new Anonymiser().anonymise({
      events: [
        {
          type: "tx",
          attributes: [
            { key: "signature", value: signature },
            { key: "acc_seq", value: `${THOR}/1234` },
            { key: "fee", value: "2000000rune" },
          ],
        },
      ],
      fee: [{ denom: "rune", amount: "2000000" }],
      reason: `emit asset 12345 less than price limit 67890 for ${THOR}`,
      msg: '{"swap":{"min_return":"987654321","to":"' + THOR + '"}}',
    });

    assert.equal(out.events[0].attributes[0].value, "anon-blob-1");
    assert.equal(out.events[0].attributes[1].value, "thor1-anon-wallet-1/1");
    // The fee attribute and the fee amount are the same coin, so they get the same rank
    assert.equal(out.events[0].attributes[2].value, `${out.fee[0].amount}rune`);
    assert.equal(out.reason, "anonymised");
    assert.deepEqual(JSON.parse(out.msg), { swap: { min_return: "2000000000", to: "thor1-anon-wallet-1" } });
  });

  test("anonymises every memo kind: numbers ranked, names replaced, actions and assets kept", () => {
    const out = new Anonymiser().anonymise({
      memos: [
        `UNBOND:${THOR}:500000000000`,
        `-:BTC/BTC:10000`,
        `+:BTC.BTC:${BTC}:myname:30`,
        `=:BTC.BTC:myname`,
        `$+:BTC.BTC:${BTC}:123456`,
      ].map((memo) => ({ memo })),
    });

    assert.deepEqual(
      out.memos.map((item: any) => item.memo),
      [
        "UNBOND:thor1-anon-wallet-1:3000000000",
        "-:BTC/BTC:1000000000",
        // An add's affiliate fee, in bps
        "+:BTC.BTC:bc1-anon-wallet-2:name1:10",
        "=:BTC.BTC:name1",
        "$+:BTC.BTC:bc1-anon-wallet-2:2000000000",
      ],
    );
  });

  test("keeps token contracts in asset names, ranks equal decimals alike, and handles large and ISO values", () => {
    const usdc = "ETH.USDC-0XA0B86991C6218B36C1D19D4A2E9EB0CE3606EB48";
    const out = new Anonymiser().anonymise({
      asset: usdc,
      a: "1.50",
      b: "1.5",
      big: 1e21,
      time: "2025-08-16T22:34:43.123Z",
    });

    assert.equal(out.asset, usdc);
    assert.equal(out.a, out.b);
    assert.equal(out.big, 1000000000);
    assert.equal(out.time, "2020-12-31T13:00:00Z");
  });

  test("keeps the all-zero placeholder txid", () => {
    assert.equal(new Anonymiser().anonymise({ txID: "0".repeat(64) }).txID, "0".repeat(64));
  });

  test("anonymised existing cases still map without errors", () => {
    for (const dir of findCaseDirs(path.join(import.meta.dirname, "cases"))) {
      const input = readCaseInput(dir);
      assert.doesNotThrow(() => runCase(new Anonymiser().anonymise(input)));
    }
  });

  test("a case gets the lowest height that maps it as its own height does", () => {
    const at = (name: string) => caseHeight(readCaseInput(path.join(import.meta.dirname, "cases", name))).height;
    // No height rule fires, or the case is below every cutoff
    assert.equal(at("send/midgard-rune"), FIXED_HEIGHT);
    // A failed tx paid its fee from failedTxFeeFromHeight
    assert.equal(at("failed/midgard-swap-insufficient-funds"), String(THORCHAIN.failedTxFeeFromHeight));
    assert.equal(at("send/midgard-rune-failed"), String(THORCHAIN.failedTxFeeFromHeight));
    // A CACAO deposit's affiliate cut became part of the swap's outbound at Mayanode v1.118.0
    assert.equal(at("maya/swap-cacao-to-rune-affiliate-fee"), "10253469");
    assert.ok(Number(FIXED_HEIGHT) < Math.min(...heightCutoffs(THORCHAIN), ...heightCutoffs(MAYA)));
  });

  test("an anonymised case sits at the lowest height its mappers read the same", () => {
    // Catches one anonymised before its mapper existed, once the mapper exists. Until then it maps to nothing, gets a
    // note, and the golden cases report it as todo
    for (const dir of findCaseDirs(path.join(import.meta.dirname, "cases"))) {
      const input = readCaseInput(dir);
      if (!input.description.endsWith("(anonymised)")) continue;
      const { height, note } = caseHeight(input);
      if (note) continue;
      const own = (input.data as { height?: unknown }).height;
      assert.equal(
        height,
        own === undefined ? FIXED_HEIGHT : String(own),
        `${dir}: a lower height maps it the same; move the folder aside and anonymise the original again`,
      );
    }
  });

  test("a case no mapper maps yet keeps its band's start, and says so", () => {
    const input = readCaseInput(path.join(import.meta.dirname, "cases", "failed/midgard-swap-insufficient-funds"));
    const unmapped = (height: string) =>
      ({ ...input, data: { ...input.data, height, type: "noSuchType" } }) as unknown as typeof input;
    const [failedFee, ...later] = heightCutoffs(THORCHAIN);
    assert.ok(failedFee === THORCHAIN.failedTxFeeFromHeight && later.every((cutoff) => cutoff > failedFee + 1));
    const { height, note } = caseHeight(unmapped(String(failedFee + 1)));
    assert.equal(height, String(failedFee));
    assert.match(String(note), /maps to no rows yet.*anonymise the original again/);
    assert.equal(caseHeight(unmapped(String(failedFee - 1))).height, FIXED_HEIGHT);
    assert.equal(caseHeight(input).note, undefined);
  });

  test("keeps the start of a failure reason that says the message ran", () => {
    const anon = (reason: string) => new Anonymiser().anonymise({ reason }).reason;
    assert.equal(
      anon(`failed to execute message; message index: 2: insufficient funds ${THOR}`),
      "failed to execute message; message index: 0: anonymised",
    );
    assert.equal(anon("out of gas in location: WriteFlat; gasWanted: 4000000"), "out of gas: anonymised");
    assert.equal(anon(`refund to ${THOR}: 100 RUNE`), "anonymised");
  });

  test("anonymised existing cases give the same row types and issues", () => {
    const shape = (input: any) => {
      const { rows, issues } = runCaseLayers(input);
      return [(rows as Record<string, string>[]).map((r) => `${r.type} ${r.baseCurrency}`), issues.map((i) => i.kind)];
    };
    const root = path.join(import.meta.dirname, "cases");
    for (const dir of findCaseDirs(root)) {
      const input = readCaseInput(dir);

      // A case of bond reads is refused (docs/specs/fixtures.md): always someone else's public wallet
      if (input.bondReads) {
        assert.throws(() => anonymiseCase(input), /can't be anonymised/);
        continue;
      }

      const { input: anonymised, note } = anonymiseCase(input);
      assert.deepEqual(shape(anonymised), shape(input), path.relative(root, dir));
      // Nothing for the reviewer to act on: the height is the lowest, and the rows agree
      assert.equal(note, undefined, path.relative(root, dir));
    }
  });

  const caseInput = (name: string) => readCaseInput(path.join(import.meta.dirname, "cases", name));
  const rowsAndIssues = (input: any) => {
    const { rows, issues } = runCaseLayers(input);
    return [(rows as Record<string, string>[]).map((r) => `${r.type} ${r.baseCurrency}`), issues.map((i) => i.kind)];
  };

  test("a deposit listed after its affiliate cut is the ranked deposit less the cut at the ranked fees", () => {
    const swap = anonymiseCase(caseInput("swap/rune-affiliate-cut-before-v3")).input;
    const action = swap.data as any;
    const bps = affiliateBps(action);
    assert.deepEqual(bps, [10n]);
    const coin = action.in[0].coins[0];
    const observed = inboundCoin({ thornodeTxs: swap.thornodeTxs ?? [] }, action.in[0].txID, coin.asset)!;
    assert.ok(leavesListed(BigInt(observed.amount), bps, BigInt(coin.amount)));

    // With no THORNode coin, the listed coin is its own rank less the cut, so that rank leaves it exactly
    const add = anonymiseCase(caseInput("maya/add-liquidity-kuji")).input.data as any;
    for (const tx of add.in) {
      const listed = BigInt(tx.coins[0].amount);
      const ownRank = (listed / RANK_STEP + 1n) * RANK_STEP;
      assert.ok(leavesListed(ownRank, affiliateBps(add), listed), tx.txID);
    }
  });

  test("a cut deposit that disagrees with THORNode, or a partly filled swap, returned or not, maps as the original", () => {
    const base = caseInput("swap/rune-affiliate-cut-before-v3");
    const variant = (change: (input: any) => void) => {
      const input = structuredClone(base) as any;
      change(input);
      return input;
    };
    const variants = {
      disagrees: variant((input) => (input.thornodeTxs[0].tx.coins[0].amount = "18900000001")),
      partlyFilled: variant((input) => (input.data.in[0].coins[0].amount = "10000000000")),
      // The rest returned to the sender: the mapper then cuts the deposited coin, with THORNode's coin
      partlyFilledReturned: variant((input) => {
        input.data.in[0].coins[0].amount = "10000000000";
        input.data.out.push({
          address: input.data.in[0].address,
          coins: [{ asset: "THOR.RUNE", amount: "8805500000" }],
          txID: "",
        });
      }),
    };
    for (const [name, input] of Object.entries(variants)) {
      const { input: anonymised, note } = anonymiseCase(input);
      assert.deepEqual(rowsAndIssues(anonymised), rowsAndIssues(input), name);
      assert.equal(note, undefined, name);
    }
    assert.ok(rowsAndIssues(variants.disagrees)[1].includes("warning"));
  });

  test("a case whose sums can't be kept maps otherwise, and anonymise says so", () => {
    // With this many amounts below the deposit, its cut would be more than one rank step: the listed coin keeps its
    // own rank, so THORNode's coin less the cut no longer leaves it
    const input = {
      ...caseInput("swap/rune-affiliate-cut-before-v3"),
      padding: Array.from({ length: 1100 }, (_, i) => i + 1),
    };
    const { note } = anonymiseCase(input as GoldenCaseInput);
    assert.match(String(note), /maps to other row types or issues than the original/);
  });

  test("a Maya liquidity auction's side stays above the deposits found, as in the original", () => {
    const input = anonymiseCase(
      readCaseInput(path.join(import.meta.dirname, "cases", "maya/liquidity-auction-rune")),
    ).input;
    const side = BigInt((input.data as any).in.find((tx: any) => !tx.txID).coins[0].amount);
    const found = (input.inbounds ?? []).reduce((sum, send) => sum + BigInt(send.in[0].coins[0].amount), 0n);
    assert.ok(side > found);
  });

  test("ranks Midgard's affiliate fee as a fee, apart from the amounts", () => {
    const out = new Anonymiser().anonymise({ amount: "50", metadata: { swap: { affiliateFee: "50" } } });
    assert.deepEqual(out, { amount: "1000000000", metadata: { swap: { affiliateFee: "10" } } });
  });
});

describe("Anonymiser: TCY claim data (docs/specs/fixtures.md)", () => {
  const claimCases = findCaseDirs(path.join(import.meta.dirname, "cases", "tcy")).filter((dir) =>
    /claim-/.test(path.basename(dir)),
  );
  const rowTypes = (input: any) =>
    (runCaseLayers(input).rows as Record<string, string>[]).map((row) => `${row.type} ${row.baseCurrency}`);
  const assetsOf = (claim: any) => [
    ...claim.claims.map((entry: any) => entry.asset),
    ...claim.savers.map((saver: any) => saver.asset),
    ...claim.loans.map((loan: any) => loan.collateralAsset),
    ...(claim.synths ?? []).map((synth: any) => synth.asset.replace("/", ".")),
  ];

  test("a trimmed claim maps to the same activities, rows and issues as the original", () => {
    assert.ok(claimCases.length >= 4);

    for (const dir of claimCases) {
      const input = readCaseInput(dir);
      assert.deepEqual(runCaseLayers(trimTcyClaim(input)), runCaseLayers(input), dir);
    }
  });

  test("an anonymised claim maps to the same row types as the original", () => {
    for (const dir of claimCases) {
      const input = readCaseInput(dir);
      assert.deepEqual(rowTypes(new Anonymiser().anonymise(input)), rowTypes(input), dir);
    }
  });

  test("keeps only the assets of the entry the action paid, and placeholders", () => {
    for (const dir of claimCases) {
      const input: any = readCaseInput(dir);
      const amount = input.data.out[0].coins[0].amount;
      const paid = input.tcyClaim.claims
        .filter((entry: any) => entry.amount === amount)
        .map((entry: any) => entry.asset);
      const kept = assetsOf(new Anonymiser().anonymise(input).tcyClaim);
      assert.deepEqual(
        kept.filter((asset: string) => !paid.includes(asset) && !asset.startsWith("A.ANON-")),
        [],
        dir,
      );
      assert.deepEqual(
        paid.filter((asset: string) => !kept.includes(asset)),
        [],
        dir,
      );
    }
  });

  test("a claim whose entry is not the first by asset gains no fee: placeholders sort first", () => {
    const input: any = readCaseInput(path.join(import.meta.dirname, "cases", "tcy", "claim-several-eth"));
    const claims = trimTcyClaim(input).tcyClaim.claims;
    assert.deepEqual(
      claims.map((entry: any) => entry.asset),
      ["A.ANON-1", "ETH.ETH"],
    );
    assert.notEqual(claims[0].amount, claims[1].amount);
    assert.ok(!rowTypes(trimTcyClaim(input)).some((type) => type.startsWith("fee ")));
  });

  test("keeps every entry of the paid amount, and two placeholders when none has it", () => {
    const input: any = readCaseInput(path.join(import.meta.dirname, "cases", "tcy", "claim-several-dai"));
    const amount = input.data.out[0].coins[0].amount;
    const twice = {
      ...input.tcyClaim,
      claims: [...input.tcyClaim.claims, { asset: "ETH.WBTC-0XAA", amount }],
      // Positions in assets the action didn't pay go
      savers: [{ asset: "ETH.ETH", units: "100" }],
      loans: [{ collateralAsset: "ETH.ETH", collateralDeposited: "100", collateralWithdrawn: "0" }],
    };
    const trimmedTwice = trimTcyClaim({ ...input, tcyClaim: twice });
    assert.deepEqual(
      trimmedTwice.tcyClaim.claims.map((entry: any) => entry.asset),
      ["ETH.DAI-0X6B175474E89094C44DA98B954EEDEAC495271D0F", "ETH.WBTC-0XAA"],
    );
    assert.deepEqual([trimmedTwice.tcyClaim.savers, trimmedTwice.tcyClaim.loans], [[], []]);
    assert.deepEqual(runCaseLayers(trimmedTwice), runCaseLayers({ ...input, tcyClaim: twice }));

    const none = { ...input.tcyClaim, claims: input.tcyClaim.claims.filter((entry: any) => entry.amount !== amount) };
    const trimmed = trimTcyClaim({ ...input, tcyClaim: none }).tcyClaim;
    assert.deepEqual(
      trimmed.claims.map((entry: any) => entry.asset),
      ["A.ANON-1", "A.ANON-2"],
    );
    assert.deepEqual([trimmed.savers, trimmed.loans, trimmed.synths], [[], [], []]);
    assert.deepEqual(rowTypes(trimTcyClaim({ ...input, tcyClaim: none })), rowTypes({ ...input, tcyClaim: none }));
  });

  test("keeps a savers position and a loan in the paid asset", () => {
    const input: any = readCaseInput(path.join(import.meta.dirname, "cases", "tcy", "claim-savers"));
    const asset = input.tcyClaim.claims[0].asset;
    const loan = { collateralAsset: asset.toLowerCase(), collateralDeposited: "100", collateralWithdrawn: "0" };
    const withLoan = { ...input, tcyClaim: { ...input.tcyClaim, loans: [loan] } };
    const trimmed = trimTcyClaim(withLoan);
    assert.deepEqual(trimmed.tcyClaim.savers, input.tcyClaim.savers);
    assert.deepEqual(trimmed.tcyClaim.loans, [loan]);
    assert.deepEqual(runCaseLayers(trimmed), runCaseLayers(withLoan));
  });

  test("keeps the opens and prices of the loan in the paid asset only, under new txids", () => {
    const input: any = readCaseInput(path.join(import.meta.dirname, "cases", "tcy", "claim-loan"));
    const [loan] = input.tcyClaim.openLoans;
    const txid = "E".repeat(64);
    const other = { ...loan, collateralAsset: "ETH.ETH", opens: [{ ...loan.opens[0], txid }] };
    const withOther = {
      ...input,
      tcyClaim: { ...input.tcyClaim, openLoans: [loan, other] },
      loanOpenUsdPrices: { ...input.loanOpenUsdPrices, [txid]: "3000" },
    };
    const trimmed = trimTcyClaim(withOther);
    assert.deepEqual(trimmed.tcyClaim.openLoans, [loan]);
    assert.deepEqual(trimmed.loanOpenUsdPrices, input.loanOpenUsdPrices);

    const out: any = new Anonymiser().anonymise(withOther);
    const txids = out.tcyClaim.openLoans[0].opens.map((open: any) => open.txid);
    assert.deepEqual(Object.keys(out.loanOpenUsdPrices), txids);
    assert.ok(!txids.some((id: string) => id in input.loanOpenUsdPrices));
    assert.deepEqual(new Set(Object.values(out.loanOpenUsdPrices)), new Set(["1"]));
  });

  test("placeholder assets survive anonymising as they are", () => {
    const input: any = readCaseInput(path.join(import.meta.dirname, "cases", "tcy", "claim-several-eth"));
    const claims = new Anonymiser().anonymise(input).tcyClaim.claims;
    assert.equal(claims[0].asset, "A.ANON-1");
    assert.notEqual(claims[0].amount, claims[1].amount);
  });
});
