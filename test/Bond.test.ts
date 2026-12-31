import { beforeEach, describe, mock, test } from "node:test";
import assert from "node:assert/strict";
import fs from "fs-extra";
import os from "os";
import path from "path";
import { Exporter } from "../src/cli/Exporter.ts";
import { readCaseInput, toBundle } from "../src/fixtures/GoldenCase.ts";
import { rewardsStillBonded } from "../src/export/summ/bond.ts";
import { runBundle } from "../src/pipeline/run.ts";
import { THORCHAIN } from "../src/domain/Protocol.ts";
import type { AccruedBondRewards } from "../src/config/ITaxConfig.ts";
import type { BondChange } from "../src/sources/thorchain/BondChanges.ts";
import { attachBonded, type RawBundle } from "../src/sources/RawBundle.ts";

// Bond rewards (docs/specs/bond.md)

const WALLET = "thor1-user-wallet-11111";
const cases = path.join(import.meta.dirname, "cases", "bond");
// An unbond of 5000 RUNE
const unbond = toBundle(readCaseInput(path.join(cases, "unbond")));
const rune = (amount: number) => `${amount}00000000`;
const rows = (bonded: string | undefined, accruedBondRewards?: AccruedBondRewards, emptied?: boolean) =>
  runBundle({ ...unbond, bonded, emptied }, THORCHAIN, { accruedBondRewards }).rows;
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

  test("with income at each churn, only the bond comes back, and the row says what was paid", () => {
    const [row, ...others] = rows(rune(4000), "income-at-each-churn");

    assert.deepEqual(others, []);
    assert.deepEqual(summary([row]), [["staking-withdrawal", "4000", "0.02", "1/1"]]);
    assert.match(row.description!, /; paid 5000 RUNE; /);
    assert.equal(row.id, rows(undefined)[0].id);
  });

  test("with income at each churn, an unbond of rewards only is its fee", () => {
    const fee = rows("0", "income-at-each-churn");

    assert.deepEqual(summary(fee), [["fee", "0.02", undefined, "1/1"]]);
    assert.match(fee[0].description!, /paid 5000 RUNE of rewards already counted as income/);
  });

  test("with income at each churn, an unbond that left nothing gives back the whole bond, though it paid less", () => {
    assert.deepEqual(summary(rows(rune(5100), "income-at-each-churn", true)), [
      ["staking-withdrawal", "5100", "0.02", "1/1"],
    ]);
    assert.deepEqual(rows(rune(5100), "income-at-each-churn"), rows(undefined));
    assert.deepEqual(rows(undefined, "income-at-each-churn"), rows(undefined));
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

  // Changes of the bond with the unbond's node
  const { nodeAddress } = (unbond.data as any).metadata.bond;
  const { height, in: requests } = unbond.data as any;
  const change = (kind: BondChange["change"], amount: string, extra: Partial<BondChange> = {}): RawBundle => ({
    source: "thornode-bond",
    protocol: "thorchain",
    wallet: WALLET,
    data: {
      node: nodeAddress,
      change: kind,
      height: Number(height) - 100,
      since: 1,
      date: `${BigInt((unbond.data as any).date) - 1_000_000_000n}`,
      amount,
      ...extra,
    },
    thornodeTxs: [],
    cosmosTxs: [],
  });
  const atChurn = 'accruedBondRewards = "income-at-each-churn"';

  test("with income at each churn, rewards and losses have rows, and the unbond gives back the bond", () => {
    const emptied = change("emptied", "0", {
      height: Number(height),
      date: (unbond.data as any).date,
      unbond: requests[0].txID,
    });

    assert.deepEqual(run([bond, unbond, change("reward", rune(5000)), change("loss", rune(1)), emptied], atChurn), {
      types: [
        ["staking-deposit", "1"],
        ["staking-withdrawal", "1"],
        ["staking", "5000"],
        ["lost", "1"],
      ],
      warnings: [],
    });
  });

  test("after a fall nothing explains, the unbond is left whole and the run warns", () => {
    const { types, warnings } = run([bond, unbond, change("unexplained", `-${rune(1)}`)], atChurn);

    assert.deepEqual(types, [
      ["staking-deposit", "1"],
      ["staking-withdrawal", "5000"],
    ]);
    assert.match(warnings[0], /1 unbond\(s\) exported whole, .*may include rewards already exported as income/);
  });

  test("a change that may have moved some of the bond counts until the bond is emptied; an unread rise doesn't", () => {
    const whole = ["staking-withdrawal", "5000"];
    const withdrawal = (...changes: RawBundle[]) =>
      run([bond, unbond, ...changes], atChurn).types.find(([type]) => type === "staking-withdrawal");

    assert.deepEqual(withdrawal(change("unexplained", rune(1))), whole);
    assert.deepEqual(withdrawal(change("unread", `-${rune(1)}`)), whole);
    assert.deepEqual(withdrawal(change("unread", rune(1))), ["staking-withdrawal", "1"]);
    assert.deepEqual(withdrawal(change("unread", "-100", { minor: true })), ["staking-withdrawal", "1"]);

    // The same bond and unbond again, 1000 blocks later
    const later = (bundle: RawBundle): RawBundle => {
      const data = structuredClone(bundle.data) as any;
      data.height = `${Number(height) + 1000}`;
      data.date = `${BigInt((unbond.data as any).date) + (data.type === "bond" ? 1n : 2n) * 1_000_000_000n}`;
      data.in[0].txID = `LATER-${data.type}`;
      return { ...bundle, data };
    };
    const emptied = change("emptied", "0", { height: Number(height), unbond: requests[0].txID });
    const { bundles, unknown } = attachBonded([
      bond,
      unbond,
      later(bond),
      later(unbond),
      change("unexplained", `-${rune(1)}`),
      emptied,
    ]);
    assert.deepEqual(unknown, [unbond]);
    assert.deepEqual(
      bundles.slice(1, 4).map(({ bonded, emptied }) => [bonded, emptied]),
      [
        [undefined, true],
        [undefined, undefined],
        [rune(1), undefined],
      ],
    );
  });

  test("rewards no longer served are an issue to enter by hand, with the amount and the blocks", () => {
    const result = runBundle(change("unread", rune(7), { height: 900, since: 300 }), THORCHAIN);

    assert.deepEqual(result.rows, []);
    assert.equal(result.issues[0].kind, "manual");
    assert.match(result.issues[0].message, /rose by 7 RUNE between blocks 300 and 900.*its rewards, less any loss/);

    const [fall] = runBundle(change("unread", `-${rune(7)}`), THORCHAIN).issues;
    assert.match(fall.message, /fell by 7 RUNE .*a loss, less its rewards/);
  });
});

describe("the rewards still in the bonds, which the balance check leaves out", () => {
  const change = (kind: "reward" | "loss", amount: string): RawBundle => ({
    source: "thornode-bond",
    protocol: "thorchain",
    wallet: WALLET,
    data: {
      node: (unbond.data as any).metadata.bond.nodeAddress,
      change: kind,
      height: 10,
      since: 1,
      date: `${BigInt((unbond.data as any).date) - 1_000_000_000n}`,
      amount,
    },
    thornodeTxs: [],
    cosmosTxs: [],
  });
  const held = (bundles: RawBundle[]) =>
    rewardsStillBonded(
      bundles.map((item) => runBundle(item, THORCHAIN, { accruedBondRewards: "income-at-each-churn" })),
    ).get(WALLET);

  test("are the rewards less the losses, until an unbond pays them", () => {
    assert.equal(held([change("reward", rune(1100)), change("loss", rune(100))]), 1000_00000000n);
    // 5000 paid: 4000 bonded and the 1000
    assert.equal(
      held([change("reward", rune(1100)), change("loss", rune(100)), { ...unbond, bonded: rune(4000), emptied: true }]),
      0n,
    );
  });

  test("are below 0 while a loss is more than the rewards, until the bond comes back whole", () => {
    assert.equal(held([change("loss", rune(100))]), -100_00000000n);
    assert.equal(held([change("loss", rune(100)), { ...unbond, bonded: rune(5100), emptied: true }]), 0n);
  });

  test("RUNE an unbond paid that has no row still shows as a difference", () => {
    // 1000 above the bond: 200 were exported as rewards, the rest was not read
    assert.equal(held([{ ...unbond, bonded: rune(4000) }]), 0n);
    assert.equal(held([change("reward", rune(200)), { ...unbond, bonded: rune(4000) }]), 0n);
    // Exported whole, so the rewards are counted twice
    assert.equal(held([change("reward", rune(200)), { ...unbond, emptied: true }]), 0n);
  });

  test("an unbond of part of the rewards leaves the rest", () => {
    assert.equal(held([change("reward", rune(1500)), { ...unbond, bonded: rune(4000) }]), 500_00000000n);
  });
});
