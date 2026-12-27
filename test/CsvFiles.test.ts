import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { csvFiles, isInRange, UPLOAD_ROLES, UPLOAD_TYPES, uploadNotes } from "../src/export/summ/files.ts";
import { PROTOCOL_ROLES, PROTOCOL_TYPES } from "../packages/summ-sync/src/plan.ts";

const wallets = [{ name: "Main", address: "thor1-user-wallet-11111", blockchain: "THOR" }];
let rowCount = 0;
const row = (time: string, wallet = "thor1-user-wallet-11111", fromTo: object = {}) =>
  ({
    timestamp: new Date(time),
    type: "receive",
    baseCurrency: "RUNE",
    baseAmount: "1",
    wallet,
    id: `row-${++rowCount}`,
    ...fromTo,
  }) as any;
const july = { from: "2025-07-01", to: "2025-07-31" };
const names = (files: { name: string; rows: any[] }[]) => files.map((file) => `${file.name} (${file.rows.length})`);

describe("CSV file layout", () => {
  test("a period includes the whole of its last day", () => {
    assert.equal(isInRange(new Date("2025-07-01T00:00:00.000Z"), july), true);
    assert.equal(isInRange(new Date("2025-07-31T23:59:59.999Z"), july), true);
    assert.equal(isInRange(new Date("2025-06-30T23:59:59.999Z"), july), false);
    assert.equal(isInRange(new Date("2025-08-01T00:00:00.000Z"), july), false);
  });

  test("with a timezone, a period is made of that zone's calendar days", () => {
    const fy = { from: "2024-07-01", to: "2025-06-30" };
    // Tokyo is UTC+9: the year ends at 15:00 UTC on 30 June
    assert.equal(isInRange(new Date("2025-06-30T14:59:59.999Z"), fy, "Asia/Tokyo"), true);
    assert.equal(isInRange(new Date("2025-06-30T15:00:00.000Z"), fy, "Asia/Tokyo"), false);
    assert.equal(isInRange(new Date("2024-06-30T15:00:00.000Z"), fy, "Asia/Tokyo"), true);
    assert.equal(isInRange(new Date("2024-06-30T14:59:59.999Z"), fy, "Asia/Tokyo"), false);
    // New York is UTC-4 in June (daylight saving) and UTC-5 in December
    assert.equal(isInRange(new Date("2025-07-01T03:59:59.999Z"), fy, "America/New_York"), true);
    assert.equal(isInRange(new Date("2025-07-01T04:00:00.000Z"), fy, "America/New_York"), false);
    const year = { from: "2025-01-01", to: "2025-12-31" };
    assert.equal(isInRange(new Date("2026-01-01T04:59:59.999Z"), year, "America/New_York"), true);
    assert.equal(isInRange(new Date("2026-01-01T05:00:00.000Z"), year, "America/New_York"), false);
  });

  test("a row after local midnight on 30 June is in the next financial year's files", () => {
    const fys = [
      { from: "2024-07-01", to: "2025-06-30" },
      { from: "2025-07-01", to: "2026-06-30" },
    ];
    const { files } = csvFiles([row("2025-06-30T19:30:00.000Z")], fys, wallets, "Asia/Tokyo");
    assert.deepEqual(
      names(files).filter((name) => !name.endsWith("(0)")),
      [
        "all.csv (1)",
        "all-2025-07-01_2026-06-30.csv (1)",
        "upload/thorchain/2025-07-01_2026-06-30_THOR_11111_Main.csv (1)",
      ],
    );
  });

  test("a row late on a month-end day is in that month's files", () => {
    const rows = [row("2025-07-31T18:00:00.000Z"), row("2025-08-01T01:00:00.000Z")];
    const { files, exported, outside } = csvFiles(rows, [july, { from: "2025-08-01", to: "2025-08-31" }], wallets);
    assert.deepEqual(names(files), [
      "all.csv (2)",
      "all-2025-07-01_2025-07-31.csv (1)",
      "upload/thorchain/2025-07-01_2025-07-31_THOR_11111_Main.csv (1)",
      "all-2025-08-01_2025-08-31.csv (1)",
      "upload/thorchain/2025-08-01_2025-08-31_THOR_11111_Main.csv (1)",
    ]);
    assert.equal(exported, 2);
    assert.equal(outside, 0);
  });

  test("rows outside every period are only in all.csv", () => {
    const { files, exported, outside } = csvFiles(
      [row("2024-01-01T00:00:00.000Z"), row("2025-07-02T00:00:00.000Z")],
      [july],
      wallets,
    );
    assert.deepEqual(names(files), [
      "all.csv (2)",
      "all-2025-07-01_2025-07-31.csv (1)",
      "upload/thorchain/2025-07-01_2025-07-31_THOR_11111_Main.csv (1)",
    ]);
    assert.equal(exported, 1);
    assert.equal(outside, 1);
  });

  test("an unknown wallet is named by its address, with a warning", () => {
    const { files, warnings } = csvFiles([row("2025-07-03T00:00:00.000Z", "thor1-other")], [july], wallets);
    assert.deepEqual(names(files).slice(2), ["2025-07-01_2025-07-31_thor1-other.csv (1)"]);
    assert.deepEqual(warnings, ["wallet not found in config: thor1-other"]);
  });

  test("an EVM wallet's rows in either case go to one file (Midgard spells it per chain)", () => {
    const evm = [{ name: "Evm", address: "0x5A0b54D5dc17e0AadC383d2db43B0a0D3E029c4c", blockchain: "ETH" }];
    const rows = [
      row("2025-07-02T00:00:00.000Z", "0x5a0b54d5dc17e0aadc383d2db43b0a0d3e029c4c"),
      row("2025-07-03T00:00:00.000Z", "0x5A0b54D5dc17e0AadC383d2db43B0a0D3E029c4c"),
    ];
    const { files, exported } = csvFiles(rows, [july], evm);
    assert.deepEqual(names(files).slice(2), ["wallets/2025-07-01_2025-07-31_ETH_29c4c_Evm.csv (2)"]);
    assert.equal(exported, 2);
  });

  describe("an L1 wallet", () => {
    const l1 = [
      { name: "Btc", address: "bc1q-user-wallet-22222", blockchain: "BTC" },
      { name: "Cacao", address: "maya1-user-wallet-33333", blockchain: "MAYA" },
    ];
    const year = { from: "2030-01-01", to: "2030-12-31" };
    const btc = (time: string, type: string, protocol: string | undefined, more: object = {}) =>
      ({
        ...row(time, "bc1q-user-wallet-22222"),
        type,
        baseCurrency: "BTC",
        trace: { role: type, ...(protocol ? { protocol } : {}) },
        ...more,
      }) as any;

    test("has a file of every row, and per protocol an upload file of the rows no import of its chain holds", () => {
      const rows = [
        btc("2030-01-02T00:00:00.000Z", "bridge-trade-out", "thorchain"),
        btc("2030-01-02T00:00:20.000Z", "receive-lp-token", "thorchain"),
        btc("2030-01-02T00:00:20.000Z", "lost", "thorchain"),
        btc("2030-01-03T00:00:00.000Z", "add-liquidity", "maya"),
        btc("2030-01-03T00:00:20.000Z", "receive-lp-token", "maya"),
        btc("2030-01-04T00:00:00.000Z", "return-lp-token", "maya", { feeCurrency: "BTC", feeAmount: "0.0001" }),
        { ...row("2030-01-05T00:00:00.000Z", "maya1-user-wallet-33333"), trace: { role: "in", protocol: "thorchain" } },
      ];
      const { files, exported } = csvFiles(rows, [year], l1);
      assert.deepEqual(names(files).slice(2), [
        "wallets/2030-01-01_2030-12-31_BTC_22222_Btc.csv (6)",
        "upload/thorchain/2030-01-01_2030-12-31_BTC_thorchain_22222_Btc.csv (2)",
        "upload/maya/2030-01-01_2030-12-31_BTC_maya_22222_Btc.csv (2)",
        // A MAYA wallet's file goes into the Maya account whatever protocol a row is of
        "upload/maya/2030-01-01_2030-12-31_MAYA_33333_Cacao.csv (1)",
      ]);
      assert.equal(exported, 7);
      // The upload copy is without the request's L1 gas, which Summ's import of the chain holds; the wallet file keeps it
      const returned = (name: string) =>
        files.find((file) => file.name.startsWith(name))!.rows.find((r) => r.type === "return-lp-token");
      assert.equal(returned("upload/maya/")!.feeAmount, undefined);
      assert.equal(returned("wallets/")!.feeAmount, "0.0001");
      assert.equal(returned("upload/maya/")!.id, returned("wallets/")!.id);
    });

    test("a loan ended by its TCY claim is uploaded; an open loan's rows of the same types are not", () => {
      const loan = (type: string, role: string) =>
        btc("2030-01-02T00:00:00.000Z", type, "thorchain", { trace: { role, protocol: "thorchain" } });
      const ended = [
        loan("collateral-withdrawal", "loan-end-collateral"),
        loan("loan-repayment", "loan-end-repayment"),
        loan("bridge-trade-out", "loan-end-trade"),
      ];
      const others = [loan("collateral-withdrawal", "in"), loan("loan-repayment", "out")];
      const { files } = csvFiles([...ended, ...others], [year], l1);
      const upload = files.find((file) => file.name.startsWith("upload/thorchain/"))!;
      assert.deepEqual(
        upload.rows.map((r) => r.trace!.role),
        ended.map((r) => r.trace.role),
      );
    });

    test("a row to upload with no protocol, or paying a native fee, is an error", () => {
      assert.throws(
        () => csvFiles([btc("2030-01-02T00:00:00.000Z", "lost", undefined)], [year], l1),
        /row has no protocol/,
      );
      const rune = btc("2030-01-02T00:00:00.000Z", "fee", "thorchain", { feeCurrency: "RUNE", feeAmount: "0.02" });
      assert.throws(() => csvFiles([rune], [year], l1), /pays its fee in RUNE/);
    });

    test("the summary says which folder goes into which account", () => {
      const rows = [btc("2030-01-02T00:00:20.000Z", "receive-lp-token", "thorchain")];
      assert.deepEqual(uploadNotes(csvFiles(rows, [year], l1).files.map((file) => file.name)), [
        "Upload every file in csv/upload/thorchain/ (1) into Summ's THORChain account",
        "csv/wallets/ (1): every row of each L1 wallet, to categorise Summ's own import of it; not uploaded. " +
          "Its LP token, fee, lost and ended loan rows are already in csv/upload/",
      ]);
    });
  });

  test("the exporter uploads the row types and roles summ-sync manages on an L1 file, and no others", () => {
    // summ-sync also takes the price helpers (spam) in older runs' files
    assert.deepEqual([...UPLOAD_TYPES, "spam"].sort(), [...PROTOCOL_TYPES].sort());
    assert.deepEqual([...UPLOAD_ROLES].sort(), [...PROTOCOL_ROLES].sort());
  });

  test("a row in a period with no wallet is an error", () => {
    assert.throws(() => csvFiles([row("2025-07-02T00:00:00.000Z", "")], [july], wallets), /failed to export all txs/);
  });
});
