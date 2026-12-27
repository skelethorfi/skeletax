import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { interpret } from "../src/interpret/registry.ts";
import type { RawBundle } from "../src/sources/RawBundle.ts";
import type { TcyClaimData } from "../src/sources/tcy/TcyClaimService.ts";
import { THORCHAIN } from "../src/domain/Protocol.ts";
import { readCaseInput, runCaseLayers, toBundle } from "../src/fixtures/GoldenCase.ts";
import { isOffChain } from "../packages/summ-sync/src/plan.ts";
import { TcyClaimService } from "../src/sources/tcy/TcyClaimService.ts";
import { RecordStore } from "../src/sources/store/RecordStore.ts";
import { MIDGARD_LIST, midgardActionBaseKey, midgardActionKey } from "../src/sources/store/Sources.ts";
import { http } from "../src/sources/http.ts";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// The savers claim case, with what the claim was for (claim list entries, savers positions, loans) replaced
function claimWith(tcyClaim: TcyClaimData | undefined): RawBundle {
  const { tcyClaim: _, ...bundle } = toBundle(readCaseInput("test/cases/tcy/claim-savers"));
  return tcyClaim ? { ...bundle, tcyClaim } : bundle;
}

const entry = { asset: "DOGE.DOGE", amount: "7047904076" };
const savers = [{ asset: "DOGE.DOGE", units: "18000000000" }];
const loan = { collateralAsset: "DOGE.DOGE", collateralDeposited: "500000000000", collateralWithdrawn: "0" };

function legsAndIssues(bundle: RawBundle) {
  const { activities, issues } = interpret(bundle, THORCHAIN);
  return {
    legs: activities[0].legs.map((leg) => `${leg.direction} ${leg.asset.notation}`),
    issues: issues.map((issue) => issue.kind),
  };
}

describe("TCY claim: what it was for (docs/specs/thorfi-collapse.md)", () => {
  test("a savers record of the entry's asset gives up the position for the TCY", () => {
    assert.deepEqual(legsAndIssues(claimWith({ claims: [entry], savers, loans: [] })), {
      legs: ["out DOGE/DOGE", "in THOR.TCY"],
      issues: [],
    });
  });

  test("a loan's claim without the loan's debt and opens is the TCY alone, with a warning", () => {
    const saversNone = [{ asset: "DOGE.DOGE", units: "0" }];
    assert.deepEqual(legsAndIssues(claimWith({ claims: [entry], savers: saversNone, loans: [loan] })), {
      legs: ["in THOR.TCY"],
      issues: ["warning"],
    });
  });

  test("a loan repaid in full is not a loan claim", () => {
    const repaid = { ...loan, collateralWithdrawn: loan.collateralDeposited };
    assert.deepEqual(legsAndIssues(claimWith({ claims: [entry], savers, loans: [repaid] })).legs, [
      "out DOGE/DOGE",
      "in THOR.TCY",
    ]);
  });

  test("savers and a loan in the same asset share one entry: the TCY alone, with a warning", () => {
    assert.deepEqual(legsAndIssues(claimWith({ claims: [entry], savers, loans: [loan] })), {
      legs: ["in THOR.TCY"],
      issues: ["warning"],
    });
  });

  test("no entry of the claim's amount: the TCY alone, with a warning", () => {
    const other = { ...entry, amount: "1" };
    assert.deepEqual(legsAndIssues(claimWith({ claims: [other], savers, loans: [] })), {
      legs: ["in THOR.TCY"],
      issues: ["warning"],
    });
  });

  test("a bundle without the claim's data (stored before it was fetched) is the TCY alone", () => {
    assert.deepEqual(legsAndIssues(claimWith(undefined)), { legs: ["in THOR.TCY"], issues: [] });
  });
});

describe("TCY claim list", () => {
  test("a failed fetch is not kept: the next call fetches again", async () => {
    const service = new TcyClaimService(new RecordStore(mkdtempSync(join(tmpdir(), "tc-ct-tcy-claim-"))));
    const get = http.get;
    let calls = 0;
    (http as any).get = async () => {
      calls += 1;
      throw new Error("gateway timeout");
    };

    try {
      await assert.rejects((service as any).loadClaimList(), /gateway timeout/);
      await assert.rejects((service as any).loadClaimList(), /gateway timeout/);
      assert.equal(calls, 2);
    } finally {
      (http as any).get = get;
    }
  });
});

// The synth claim case (a THORChain address that held synths), with what the claim was for replaced
function synthClaimWith(tcyClaim: TcyClaimData | undefined): RawBundle {
  const { tcyClaim: _, ...bundle } = toBundle(readCaseInput("test/cases/tcy/claim-synth"));
  return tcyClaim ? { ...bundle, tcyClaim } : bundle;
}

const btc = { asset: "BTC.BTC", amount: "6358541635" };
const heldBtc = { asset: "BTC/BTC", amount: "60000" };
const avax = { asset: "AVAX.AVAX", amount: "26000000" };

describe("TCY claim for a synth the address held (docs/specs/thorfi-collapse.md, Synths)", () => {
  const claim = (tcyClaim: TcyClaimData | undefined) => interpret(synthClaimWith(tcyClaim), THORCHAIN);
  const legs = (tcyClaim: TcyClaimData | undefined) =>
    claim(tcyClaim).activities[0].legs.map((leg) => `${leg.direction} ${leg.role} ${leg.asset.notation}`);

  test("the whole holding of the entry's synth is given up for the TCY", () => {
    assert.deepEqual(legs({ claims: [btc], savers: [], loans: [], synths: [heldBtc] }), [
      `out principal ${heldBtc.asset}`,
      "in principal THOR.TCY",
      "out gas THOR.RUNE",
    ]);
  });

  test("a synth of another asset, no synth record, or a savers position of the asset: not a synth claim", () => {
    const other = { asset: "ETH/ETH", amount: "5" };
    assert.deepEqual(legs({ claims: [btc], savers: [], loans: [], synths: [other] }), [
      "in principal THOR.TCY",
      "out gas THOR.RUNE",
    ]);
    assert.deepEqual(legs({ claims: [btc], savers: [], loans: [] }), ["in principal THOR.TCY", "out gas THOR.RUNE"]);
    const saversOfIt = [{ asset: "BTC.BTC", units: "7" }];
    assert.equal(legs({ claims: [btc], savers: saversOfIt, loans: [], synths: [heldBtc] })[0], "out principal BTC/BTC");
    assert.equal(
      claim({ claims: [btc], savers: saversOfIt, loans: [], synths: [heldBtc] }).activities[0].legs[0].asset.kind,
      "position",
    );
  });

  test("of several entries, only the one whose asset sorts first pays the fee and keeps the key without its amount", () => {
    const entries = { claims: [btc, avax], savers: [], loans: [], synths: [heldBtc] };
    const { activities } = claim(entries);
    assert.equal(
      activities[0].legs.some((leg) => leg.role === "gas"),
      false,
    );
    assert.match(activities[0].id, /\.6358541635$/);
    const firstOnly = claim({ ...entries, claims: [btc, { ...avax, amount: "0" }] }).activities[0];
    assert.equal(
      firstOnly.legs.some((leg) => leg.role === "gas"),
      true,
    );
    assert.doesNotMatch(firstOnly.id, /\.6358541635$/);
  });

  test("two entries of the claim's amount: one action for both, receiving the TCY of both, with a warning", () => {
    const twin = { asset: "ETH.USDT-0XDAC17F958D2EE523A2206206994597C13D831EC7", amount: btc.amount };
    const { activities, issues } = claim({ claims: [btc, twin], savers: [], loans: [], synths: [heldBtc] });
    const principal = activities[0].legs.filter((leg) => leg.role === "principal");
    assert.deepEqual(
      principal.map((leg) => leg.direction),
      ["in"],
    );
    assert.equal(principal[0].amount.base, 2n * BigInt(btc.amount));
    assert.deepEqual(
      issues.map((issue) => issue.kind),
      ["warning"],
    );
  });

  test("with several entries, an action that matches none is not the first: no fee, its own key", () => {
    const { activities } = claim({ claims: [{ ...btc, amount: "1" }, avax], savers: [], loans: [], synths: [] });
    assert.equal(
      activities[0].legs.some((leg) => leg.role === "gas"),
      false,
    );
    assert.match(activities[0].id, /\.6358541635$/);
  });
});

describe("the actions of one claim tx (docs/specs/thorfi-collapse.md)", () => {
  const action = synthClaimWith(undefined).data as any;
  const paying = (amount: string) => ({
    ...action,
    out: [{ ...action.out[0], coins: [{ ...action.out[0].coins[0], amount }] }],
  });

  test("each entry's action has its own key, by its TCY amount", () => {
    assert.notEqual(midgardActionKey(paying("1")), midgardActionKey(paying("2")));
    assert.match(midgardActionKey(paying("1")), /^tcy_claim\.[0-9A-F]{64}\.1$/);
  });

  test("a wallet's list stores each entry once, and two actions nothing tells apart as one", async () => {
    const store = new RecordStore(mkdtempSync(join(tmpdir(), "tc-ct-tcy-claim-")));
    const listed = await store.list(
      "midgard",
      "thor1-user-wallet-11111",
      async () => ({ data: [paying("99"), paying("99"), paying("100")], url: "" }),
      MIDGARD_LIST,
    );
    assert.equal(listed.length, 2);
  });
  test("a store whose list has a claim under its old key lists it once", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tc-ct-tcy-claim-"));
    const oldKey = (item: any) => midgardActionBaseKey(item);
    await new RecordStore(dir).list("midgard", "w", async () => ({ data: [paying("5")], url: "" }), {
      ...MIDGARD_LIST,
      keyOf: oldKey,
    });
    const listed = await new RecordStore(dir).list(
      "midgard",
      "w",
      async () => ({ data: [paying("5")], url: "" }),
      MIDGARD_LIST,
    );
    assert.equal(listed.length, 1);
  });

  test("other actions listed twice still stop the run", async () => {
    const store = new RecordStore(mkdtempSync(join(tmpdir(), "tc-ct-tcy-claim-")));
    const send = { ...paying("5"), type: "send" };
    await assert.rejects(
      store.list("midgard", "w", async () => ({ data: [send, send], url: "" }), MIDGARD_LIST),
      /two records with the key/,
    );
  });
});

describe("the claim tx's fee row (docs/specs/thorfi-collapse.md, The claim tx and its fee)", () => {
  const input = readCaseInput("test/cases/tcy/claim-synth");
  const rune = input.usdPrices?.["THOR.RUNE"];
  const rows = (tcyClaim: TcyClaimData) => runCaseLayers({ ...input, tcyClaim }).rows as Record<string, string>[];

  test("a receive claim from the THORChain wallet: the fee row first, at RUNE's price, and no fee on the claim's rows", () => {
    const out = rows({ claims: [btc], savers: [], loans: [], synths: [] });
    assert.deepEqual(
      out.map((row) => row.type),
      ["fee", "receive", "staking-deposit"],
    );
    assert.deepEqual([out[0].baseCurrency, out[0].baseAmount, out[0].referencePricePerUnit], ["RUNE", "0.02", rune]);
    assert.equal(
      out.slice(1).some((row) => row.feeAmount),
      false,
    );
  });

  test("a synth claim: the synth valued at the TCY, the fee at RUNE", () => {
    const out = rows({ claims: [btc], savers: [], loans: [], synths: [heldBtc] });
    assert.equal(out[0].referencePricePerUnit, rune);
    const tcyPrice = Number(input.usdPrices?.["THOR.TCY"]);
    const expected = (Number(btc.amount) * tcyPrice) / Number(heldBtc.amount);
    const given = Number(out.find((row) => row.type === "bridge-trade-out")?.referencePricePerUnit);
    assert.ok(Math.abs(given - expected) < expected * 1e-9, `${given} ≈ ${expected}`);
  });
});

describe("TCY claim of a loan: the claim ends it (docs/specs/loans.md, Loans open at the ThorFi collapse)", () => {
  const asset = "BTC.BTC";
  const { tcyClaim: _, loanOpenUsdPrices: __, ...claimCase } = readCaseInput("test/cases/tcy/claim-loan");
  const amount = "30000000000";
  const input: typeof claimCase = JSON.parse(
    JSON.stringify(claimCase).replaceAll(`"${(claimCase.data as any).out[0].coins[0].amount}"`, `"${amount}"`),
  );
  const opens = [
    { txid: "A1", date: "1900000000000000000", amount: "100000000" },
    { txid: "A2", date: "1900086400000000000", amount: "300000000" },
  ];

  // Two opens of 1 and 3 BTC at 10 and 20 USD, a debt of 100 TOR, and 300 TCY at 0.5 USD
  function run(change: { debtIssued?: string; debtRepaid?: string; deposited?: string } = {}, more: object = {}) {
    const { debtIssued = "10000000000", debtRepaid = "0", deposited = "399000000" } = change;
    return runCaseLayers({
      ...input,
      usdPrices: { "THOR.TCY": "0.5" },
      loanOpenUsdPrices: { A1: "10", A2: "20" },
      tcyClaim: {
        claims: [{ asset, amount }],
        savers: [],
        loans: [{ collateralAsset: asset, collateralDeposited: deposited, collateralWithdrawn: "0" }],
        openLoans: [{ collateralAsset: asset, debtIssued, debtRepaid, opens }],
      },
      ...more,
    });
  }
  const rowsOf = (result: { rows: object[] }) => result.rows as Record<string, string>[];
  const brief = (result: { rows: object[] }) => rowsOf(result).map((row) => [row.type, row.baseAmount]);

  test("the collateral is split between the debt and the TCY, a dollar for each, and adds up", () => {
    const rows = rowsOf(run());
    assert.deepEqual(
      rows.map((row) => [row.type, row.baseCurrency, row.baseAmount]),
      [
        ["collateral-withdrawal", "BTC", "4"],
        ["loan-repayment", "BTC", "1"],
        ["bridge-trade-out", "BTC", "3"],
        ["bridge-trade-in", "TCY", "300"],
        ["staking-deposit", "TCY", "300"],
      ],
    );
    // Deposited at (1 × 10 + 3 × 20) ÷ 4. The claim counted it at (300 + 100) ÷ 4: 1 BTC pays the 100 USD debt, and
    // 3 BTC are given up for TCY worth 300 × 0.5
    assert.deepEqual(
      rows.map((row) => row.referencePricePerUnit),
      ["17.5", "100", "50", "0.5", "0.5"],
    );
    assert.equal(new Set(rows.map((row) => row.id)).size, 5);
    // No tx of the collateral's chain moved it: its rows are uploaded, by their role
    assert.deepEqual(
      rows.map((row) => isOffChain(row as any)),
      [true, true, true, false, false],
    );
  });

  test("what was repaid is not debt", () => {
    assert.deepEqual(brief(run({ debtIssued: "30000000000", debtRepaid: "20000000000" })).slice(1, 3), [
      ["loan-repayment", "1"],
      ["bridge-trade-out", "3"],
    ]);
  });

  test("no debt, or more repaid than issued: the whole collateral is for the TCY, and no repayment row", () => {
    for (const debtRepaid of ["10000000000", "10000000001"]) {
      const rows = rowsOf(run({ debtRepaid }));
      assert.deepEqual(
        rows.map((row) => row.type),
        ["collateral-withdrawal", "bridge-trade-out", "bridge-trade-in", "staking-deposit"],
      );
      assert.equal(rows[1].baseAmount, "4");
      assert.equal(Number(rows[1].referencePricePerUnit), 37.5);
      assert.match(rows[3].description, /^4\/4 - /);
    }
  });

  test("opens that do not cover the collateral, or a missing price: a receive, with a warning", () => {
    const results = [
      run({ deposited: "400000001" }),
      run({}, { usdPrices: undefined }),
      run({}, { loanOpenUsdPrices: { A1: "10" } }),
      run({}, { loanOpenUsdPrices: undefined }),
    ];
    for (const result of results) {
      assert.deepEqual(
        rowsOf(result).map((row) => row.type),
        ["receive", "staking-deposit"],
      );
      assert.deepEqual(
        result.issues.map((issue) => issue.kind),
        ["warning"],
      );
    }
  });
});

describe("TCY claim: a loan's debt and opens, as fetched", () => {
  const borrower = "bc1-borrower";
  const loanAction = (txType: string, date: string, more: object = {}) => ({
    type: "swap",
    status: "success",
    date,
    metadata: { swap: { txType } },
    in: [{ address: borrower.toUpperCase(), txID: `IN${date}`, coins: [{ asset: "BTC.BTC", amount: "100" }] }],
    out: [{ address: "thor1-other", txID: "OUT", coins: [{ asset: "THOR.RUNE", amount: "5" }] }],
    ...more,
  });
  const paidBack = (address: string) => ({
    out: [{ address, txID: "OUT", coins: [{ asset: "BTC.BTC", amount: "90" }] }],
  });
  const actions = [
    loanAction("loanOpen", "9"),
    loanAction("loanOpen", "8", { status: "pending" }),
    loanAction("loanOpen", "7", { status: "pending", out: [] }),
    loanAction("loanOpen", "6", {
      in: [{ address: borrower, txID: "ETH", coins: [{ asset: "ETH.ETH", amount: "1" }] }],
    }),
    // A repayment that paid nothing back, and one that paid another address, do not close the loan
    loanAction("loanRepayment", "5", { out: [] }),
    loanAction("loanRepayment", "4", paidBack("bc1-another")),
    loanAction("loanOpen", "3"),
    loanAction("loanRepayment", "2", paidBack(borrower)),
    loanAction("loanOpen", "1"),
  ];
  const pool = (asset: string, withdrawn: string) => ({
    collateral_asset: asset,
    collateral_deposited: "290",
    collateral_withdrawn: withdrawn,
    debt_issued_tor: "70",
    debt_repaid_tor: "20",
  });

  async function claimFrom(store: RecordStore, address: string, loans: object[]) {
    const service = new TcyClaimService(store);
    (service as any).claimList = Promise.resolve([]);
    const get = http.get;
    const urls: string[] = [];
    (http as any).get = async (url: string) => {
      urls.push(url);
      if (url.includes("/v2/borrower/")) return { data: { pools: loans } };
      // Two pages: a full one, and the rest
      if (url.includes("nextPageToken=77")) return { data: { actions, meta: {} } };
      if (url.includes("/v2/actions?"))
        return { data: { actions: Array(50).fill(loanAction("other", "0")), meta: { nextPageToken: "77" } } };
      return { data: { pools: [], coins: [] } };
    };

    try {
      return { claim: await service.getClaim(address, 7, new Date("2030-01-01T00:00:00Z")), urls };
    } finally {
      (http as any).get = get;
    }
  }
  const newStore = () => new RecordStore(mkdtempSync(join(tmpdir(), "tc-ct-tcy-claim-")));

  test("the opens since the last repayment that paid the collateral back, oldest first, of the open loans", async () => {
    const { claim } = await claimFrom(newStore(), borrower, [pool("BTC.BTC", "0"), pool("ETH.ETH", "290")]);
    assert.deepEqual(claim?.openLoans, [
      {
        collateralAsset: "BTC.BTC",
        debtIssued: "70",
        debtRepaid: "20",
        opens: ["3", "8", "9"].map((date) => ({ txid: `IN${date}`, date, amount: "100" })),
      },
    ]);
  });

  // What Midgard answers for the borrower the second time, and for its loan actions
  const incomplete: [string, object[] | undefined, object[]][] = [
    ["without the open loan", undefined, actions],
    ["with the loan closed", [pool("BTC.BTC", "290")], actions],
    ["without the loan's opens", [pool("BTC.BTC", "0")], []],
  ];

  for (const [name, second, loanActions] of incomplete) {
    test(`an answer ${name} is an error, and is not stored`, async () => {
      const dir = mkdtempSync(join(tmpdir(), "tc-ct-tcy-claim-"));
      const service = new TcyClaimService(new RecordStore(dir));
      (service as any).claimList = Promise.resolve([]);
      const get = http.get;
      let asked = 0;
      (http as any).get = async (url: string) => {
        if (url.includes("/v2/actions?")) return { data: { actions: loanActions, meta: {} } };
        if (!url.includes("/v2/borrower/")) return { data: { pools: [] } };
        if (++asked === 1) return { data: { pools: [pool("BTC.BTC", "0")] } };
        if (second) return { data: { pools: second } };
        throw Object.assign(new Error("not found"), { response: { status: 404 } });
      };

      try {
        await assert.rejects(
          service.getClaim(borrower, 7, new Date("2030-01-01T00:00:00Z")),
          /no open loan of BTC\.BTC/,
        );
      } finally {
        (http as any).get = get;
      }

      // The next run fetches it
      const { claim } = await claimFrom(new RecordStore(dir), borrower, [pool("BTC.BTC", "0")]);
      assert.equal(claim?.openLoans?.length, 1);
    });
  }

  test("a loan whose only open is pending with no output is stored, without opens", async () => {
    const service = new TcyClaimService(newStore());
    (service as any).claimList = Promise.resolve([]);
    const get = http.get;
    const only = [loanAction("loanOpen", "7", { status: "pending", out: [] })];
    (http as any).get = async (url: string) => {
      if (url.includes("/v2/actions?")) return { data: { actions: only, meta: {} } };
      return { data: { pools: url.includes("/v2/borrower/") ? [pool("BTC.BTC", "0")] : [] } };
    };

    try {
      const claim = await service.getClaim(borrower, 7, new Date("2030-01-01T00:00:00Z"));
      assert.deepEqual(claim?.openLoans, [
        { collateralAsset: "BTC.BTC", debtIssued: "70", debtRepaid: "20", opens: [] },
      ]);
    } finally {
      (http as any).get = get;
    }
  });

  test("no open loan: none fetched; a stored claim gets them once, then from the store", async () => {
    const none = await claimFrom(newStore(), borrower, [pool("BTC.BTC", "290")]);
    assert.equal("openLoans" in none.claim!, false);
    assert.equal(
      none.urls.some((url) => url.includes("/v2/actions?")),
      false,
    );

    const store = newStore();
    const first = await claimFrom(store, borrower, [pool("BTC.BTC", "0")]);
    const second = await claimFrom(store, borrower, []);
    assert.deepEqual(second.claim, first.claim);
    assert.deepEqual(second.urls, []);
  });

  test("a replay of a run made before they were kept has none", async () => {
    const store = newStore();
    await claimFrom(store, borrower, [pool("BTC.BTC", "0")]);
    (store as any).addedSinceReplay = (source: string) => source === "tcy-claim-loans";
    const { claim } = await claimFrom(store, borrower, []);
    assert.equal(claim?.loans.length, 1);
    assert.equal("openLoans" in claim!, false);
  });
});
