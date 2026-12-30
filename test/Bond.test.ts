import { beforeEach, describe, mock, test } from "node:test";
import assert from "node:assert/strict";
import fs from "fs-extra";
import os from "os";
import path from "path";
import { Exporter } from "../src/cli/Exporter.ts";
import { readCaseInput, toBundle } from "../src/fixtures/GoldenCase.ts";
import { runBundle } from "../src/pipeline/run.ts";
import { THORCHAIN } from "../src/domain/Protocol.ts";
import type { RawBundle } from "../src/sources/RawBundle.ts";

// Bond rewards (docs/specs/bond.md)

const WALLET = "thor1-user-wallet-11111";
const cases = path.join(import.meta.dirname, "cases", "bond");
// An unbond of 5000 RUNE
const unbond = toBundle(readCaseInput(path.join(cases, "unbond")));
const rune = (amount: number) => `${amount}00000000`;
const rows = (bonded: string | undefined, accruedBondRewards?: "income-on-unbond") =>
  runBundle({ ...unbond, bonded }, THORCHAIN, { accruedBondRewards }).rows;
const summary = (result: ReturnType<typeof rows>) =>
  result.map((row) => [row.type, row.baseAmount, row.feeAmount, row.description?.split(" - ")[0]]);

describe("an unbond's rows", () => {
  test("the reward has a row of its own; the withdrawal keeps its ID and the fee", () => {
    const split = rows(rune(4000), "income-on-unbond");

    assert.deepEqual(summary(split), [
      ["staking-withdrawal", "4000", "0.02", "1/2"],
      ["staking", "1000", "", "2/2"],
    ]);
    assert.equal(split[0].id, rows(undefined)[0].id);
    assert.notEqual(split[0].id, split[1].id);
  });

  test("an unbond of rewards only is one reward row, with the fee", () => {
    assert.deepEqual(summary(rows("0", "income-on-unbond")), [["staking", "5000", "0.02", "1/1"]]);
  });

  test("without a reward, without what was bonded, or without the key, the row is as before", () => {
    const whole = rows(undefined);

    assert.deepEqual(summary(whole), [["staking-withdrawal", "5000", "0.02", "1/1"]]);
    assert.deepEqual(rows(rune(5000), "income-on-unbond"), whole);
    assert.deepEqual(rows(rune(6000), "income-on-unbond"), whole);
    assert.deepEqual(rows(undefined, "income-on-unbond"), whole);
    assert.deepEqual(rows(rune(4000)), whole);
  });
});

describe("a run with a bond and its unbond", () => {
  beforeEach(() => {
    mock.method(console, "log", () => {});
    mock.method(console, "warn", () => {});
  });

  // A bond of 1 RUNE, then the unbond of 5000
  const bond = toBundle(readCaseInput(path.join(cases, "bond")));

  function run(bundles: RawBundle[], ...keys: string[]) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tct-bond-"));
    const file = path.join(dir, "config.toml");
    fs.writeFileSync(
      file,
      [
        'fromDate = "2020-01-01"',
        'toDate = "2020-12-31"',
        'frequency = "yearly"',
        ...keys,
        "",
        "[[wallets]]",
        'name = "Main"',
        `address = "${WALLET}"`,
        'blockchain = "THOR"',
      ].join("\n"),
    );
    const exporter = new Exporter(file, { offline: true, today: new Date("2030-01-01") });
    const types = exporter.getRows(bundles, path.join(dir, "run")).map((row) => [row.type, row.baseAmount]);
    return { types, warnings: exporter.endWarnings.filter((line) => /unbond/.test(line)) };
  }

  test("with accruedBondRewards, what is above the bond is income", () => {
    assert.deepEqual(run([bond, unbond], 'accruedBondRewards = "income-on-unbond"'), {
      types: [
        ["staking-deposit", "1"],
        ["staking-withdrawal", "1"],
        ["staking", "4999"],
      ],
      warnings: [],
    });
  });

  test("without it, the rows are as before and the run warns", () => {
    const { types, warnings } = run([bond, unbond]);

    assert.deepEqual(types, [
      ["staking-deposit", "1"],
      ["staking-withdrawal", "5000"],
    ]);
    assert.equal(warnings.length, 1);
    assert.match(
      warnings[0],
      /1 unbond\(s\) paid more RUNE than was bonded .*Set accruedBondRewards = "income-on-unbond"/,
    );
  });

  test("an unbond whose bond is not listed is left whole, with a warning only when the key is set", () => {
    const whole = [["staking-withdrawal", "5000"]];
    const { types, warnings } = run([unbond], 'accruedBondRewards = "income-on-unbond"');

    assert.deepEqual(types, whole);
    assert.match(warnings[0], /1 unbond\(s\) exported without bond rewards, as what was bonded is not known/);
    assert.deepEqual(run([unbond]), { types: whole, warnings: [] });
  });
});
