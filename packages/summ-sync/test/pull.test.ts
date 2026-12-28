import { test } from "node:test";
import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { changesFile } from "../src/changes.ts";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  actionsHeldTwiceAcrossImports,
  actionsSharingTxAcrossImports,
  actionsWithTxids,
  pull,
  rangeOf,
} from "../src/pull.ts";
import {
  latestSnapshot,
  legsOf,
  type PullRange,
  readSnapshot,
  readSnapshotFile,
  snapshotNames,
} from "../src/snapshot.ts";

test("actionsWithTxids finds listed actions by tx hash, in any case and with or without 0x", () => {
  const txid = "ab".repeat(32);
  const actions = [
    { tags: [], "Action ID": "a1", "Tx Hash": `0x${txid.toUpperCase()}` },
    { tags: [], "Action ID": "a2", "Tx Hash": "cd".repeat(32) },
    { tags: [], "Action ID": "a3" },
    { tags: [], "Action ID": "a4", "Tx Hash": `${txid}__2` },
    { tags: [], "Action ID": "a5", "Tx Hash": `${txid}-0` },
  ];
  assert.deepEqual(actionsWithTxids(actions, new Set([txid])), ["a1", "a4", "a5"]);
});

/** Summ as a fake MCP server. `state.ids` is what the list shows now, `state.legs` each action's outgoing legs. Like
 * Summ, an edit may keep an action's id. `state.before` runs before each inspect, to change Summ during a pull. */
function fakeSumm(ids: string[], legs: Record<string, unknown[]> = {}) {
  const state = {
    ids,
    legs,
    sourceIds: null as string[] | null,
    /** What a query by currency finds: none unless set. */
    currencyIds: [] as string[],
    gone: new Set<string>(),
    holders: {} as Record<string, string>,
    before: (_: string) => {},
    settings: '{\n  "collateralAsNonTaxable": false\n}',
  };
  const inspected: string[] = [];
  const filters: unknown[] = [];
  const client = {
    connect: async () => {},
    callTool: async (name: string, args: Record<string, unknown>) => {
      if (name === "get_tax_settings") return state.settings;
      if (name === "query_summ_transactions") {
        filters.push(args.filter);
        const isSource = JSON.stringify(args.filter ?? "").includes('"source"');
        const isCurrency = JSON.stringify(args.filter ?? "").includes('"txCurrency"');
        const actionIds = isCurrency ? state.currencyIds : isSource ? (state.sourceIds ?? state.ids) : state.ids;
        const blocks = actionIds.map(
          (id, i) =>
            `## ${i + 1}. send\n- **Action ID**: \`${id}\`\n- **Tx Hash**: \`h${id}\`\n- **Action Category**: send`,
        );
        return `# Transactions (Page 1 of 1, ${actionIds.length} returned, ${actionIds.length} total)\n\n${blocks.join("\n\n")}`;
      }
      if (args.transactionId) {
        const held = state.holders[args.transactionId as string];
        if (!held)
          throw new Error(`inspect_transaction: Transaction '${String(args.transactionId)}' was not found. Use it.`);
        return `\`\`\`json\n${JSON.stringify({ _id: held, outgoing: state.legs[held] ?? [] })}\n\`\`\`\n`;
      }
      const id = args.actionId as string;
      state.before(id);
      if (state.gone.has(id)) throw new Error(`inspect_transaction: Action '${id}' was not found.`);
      inspected.push(id);
      const action = { _id: id, outgoing: state.legs[id] ?? [] };
      return `\`\`\`json\n${JSON.stringify(action)}\n\`\`\`\n## Change History\n- 1 Jan 2024 10:00 · import (original)\n`;
    },
  };
  return { client, inspected, filters, state };
}

const quiet = async (fn: () => Promise<void>) => {
  const log = console.log;
  console.log = () => {};
  try {
    await fn();
  } finally {
    console.log = log;
  }
};
const stateDirOf = () => {
  const stateDir = mkdtempSync(join(tmpdir(), "summ-sync-pull-"));
  writeFileSync(join(stateDir, "summ-sync.json"), JSON.stringify({ managedSources: ["csv-source"] }));
  return stateDir;
};
const HOUR = 3_600_000;
const T0 = Date.parse("2026-01-01T00:00:00Z");

test("every pull reads every detail, so an edit that keeps its action id is seen", () =>
  quiet(async () => {
    const stateDir = stateDirOf();
    const summ = fakeSumm(["a1", "a2"], { a2: [{ _id: "l", quantity: 1, price: 1 }] });
    await pull(stateDir, undefined, { client: summ.client, now: T0 });
    assert.deepEqual(summ.inspected.sort(), ["a1", "a2"]);
    summ.inspected.length = 0;
    summ.state.legs.a2 = [{ _id: "l", quantity: 1, price: 2 }];
    const file = await pull(stateDir, undefined, { client: summ.client, now: T0 + HOUR });
    assert.deepEqual(summ.inspected.sort(), ["a1", "a2"]);
    assert.equal(readSnapshot(file).legs[0].price, 2);
    const snapshot = readSnapshotFile(file);
    assert.deepEqual([snapshot.version, snapshot.total, snapshot.details, snapshot.rounds], [2, 2, 2, 2]);
    // The second pull says what moved in Summ since the first (spec: Changes on pull)
    assert.match(readFileSync(changesFile(file), "utf8"), /## Fields changed\n\n- price: 1 to 2, on /);
  }));

test("the snapshot holds Summ's own setting for collateral; one that cannot be read is a warning, not a lost pull", (t) =>
  quiet(async () => {
    const summ = fakeSumm(["a1"]);
    const held = async () =>
      readSnapshotFile(await pull(stateDirOf(), undefined, { client: summ.client, now: T0 })).collateralAsNonTaxable;
    assert.equal(await held(), false);
    summ.state.settings = '{ "collateralAsNonTaxable": true }';
    assert.equal(await held(), true);
    const warn = t.mock.method(console, "warn", () => {});
    summ.state.settings = '{ "collateral": "taxed" }';
    assert.equal(await held(), undefined);
    const said = String(warn.mock.calls[0].arguments[0]);
    assert.match(said, /could not read Summ's tax setting for collateral \(its answer has changed.*The pull goes on/);
    // The user's tax settings are not printed
    assert.ok(!said.includes("taxed"));
  }));

test("takenAt is when the pull started, so a write during it counts as after it", () =>
  quiet(async () => {
    const file = await pull(stateDirOf(), undefined, { client: fakeSumm(["a1"]).client, now: T0 });
    assert.equal(readSnapshotFile(file).takenAt, new Date(T0).toISOString());
  }));

test("a stopped pull leaves no snapshot and goes on from what it read", () =>
  quiet(async () => {
    const stateDir = stateDirOf();
    const summ = fakeSumm(["a1", "a2", "a3"]);
    summ.state.before = (id) => {
      if (id === "a2") throw new Error("stopped");
    };
    await assert.rejects(pull(stateDir, undefined, { client: summ.client, now: T0 }), /stopped/);
    assert.deepEqual(snapshotNames(stateDir), []);
    summ.inspected.length = 0;
    summ.state.before = () => {};
    const file = await pull(stateDir, undefined, { client: summ.client, now: T0 + HOUR });
    assert.deepEqual(summ.inspected.sort(), ["a2", "a3"]);
    assert.deepEqual([...readSnapshot(file).history.keys()], ["a1", "a2", "a3"]);
    assert.equal(readSnapshotFile(file).takenAt, new Date(T0).toISOString());
  }));

test("a line cut off by a stop is read again", () =>
  quiet(async () => {
    const stateDir = stateDirOf();
    const summ = fakeSumm(["a1", "a2"]);
    summ.state.before = (id) => {
      if (id === "a2") throw new Error("stopped");
    };
    await assert.rejects(pull(stateDir, undefined, { client: summ.client, now: T0 }), /stopped/);
    const journal = join(stateDir, "snapshots", readdirSync(join(stateDir, "snapshots"))[0]);
    appendFileSync(journal, '{"a":"a2","action":{"_id"');
    summ.state.before = () => {};
    summ.inspected.length = 0;
    const file = await pull(stateDir, undefined, { client: summ.client, now: T0 + HOUR });
    assert.deepEqual(summ.inspected, ["a2"]);
    assert.deepEqual([...readSnapshot(file).history.keys()], ["a1", "a2"]);
  }));

test("a stopped pull over a day old is not resumed", () =>
  quiet(async () => {
    const stateDir = stateDirOf();
    const summ = fakeSumm(["a1", "a2"]);
    summ.state.before = (id) => {
      if (id === "a2") throw new Error("stopped");
    };
    await assert.rejects(pull(stateDir, undefined, { client: summ.client, now: T0 }), /stopped/);
    summ.state.before = () => {};
    summ.inspected.length = 0;
    await pull(stateDir, undefined, { client: summ.client, now: T0 + 25 * HOUR });
    assert.deepEqual(summ.inspected.sort(), ["a1", "a2"]);
  }));

test("an action rebuilt during the pull is read under its new id, and only the new list counts", () =>
  quiet(async () => {
    const stateDir = stateDirOf();
    const summ = fakeSumm(["a1", "a2"]);
    // a2 is rebuilt as a3 just before it is read
    summ.state.before = (id) => {
      if (id !== "a2" || summ.state.gone.has("a2")) return;
      summ.state.gone.add("a2");
      summ.state.ids = ["a1", "a3"];
    };
    const file = await pull(stateDir, undefined, { client: summ.client, now: T0 });
    const snapshot = readSnapshotFile(file);
    assert.deepEqual(
      snapshot.actions.map((a) => a.id),
      ["a1", "a3"],
    );
    assert.equal(snapshot.rounds, 3);
    assert.deepEqual([...readSnapshot(file).history.keys()], ["a1", "a3"]);
  }));

test("a list that keeps changing writes no snapshot, and says so", () =>
  quiet(async () => {
    const stateDir = stateDirOf();
    const summ = fakeSumm(["a1"]);
    let n = 1;
    summ.state.before = () => {
      summ.state.ids = [`a${++n}`];
    };
    await assert.rejects(pull(stateDir, undefined, { client: summ.client, now: T0 }), /kept changing/);
    assert.deepEqual(snapshotNames(stateDir), []);
  }));

test("a list page Summ worded differently stops the pull at once, with no snapshot", () =>
  quiet(async () => {
    const stateDir = stateDirOf();
    const summ = fakeSumm(["a1", "a2"]);
    const callTool = summ.client.callTool;
    let lists = 0;
    summ.client.callTool = async (name, args) => {
      const text = await callTool(name, args);
      if (name !== "query_summ_transactions") return text;
      lists++;
      return text.replace("**Action ID**: `a2`", "**Action**: `a2`");
    };
    await assert.rejects(
      pull(stateDir, undefined, { client: summ.client, now: T0 }),
      /no longer reads as summ-sync expects/,
    );
    assert.equal(lists, 1);
    assert.deepEqual(snapshotNames(stateDir), []);
  }));

test("an action only the source query lists never settles into a snapshot", () =>
  quiet(async () => {
    const stateDir = stateDirOf();
    const summ = fakeSumm(["a1"]);
    summ.state.sourceIds = ["a1", "a2"];
    await assert.rejects(pull(stateDir, undefined, { client: summ.client, now: T0 }), /kept changing/);
  }));

test("a leg in two actions is read again, and writes no snapshot until it settles", () =>
  quiet(async () => {
    const leg = { _id: "l", quantity: 1 };
    const stuck = stateDirOf();
    const summ = fakeSumm(["a1", "a2"], { a1: [leg], a2: [leg] });
    await assert.rejects(pull(stuck, undefined, { client: summ.client, now: T0 }), /kept changing/);
    assert.deepEqual(snapshotNames(stuck), []);
    // Settled later: the stale read is replaced
    const settles = stateDirOf();
    const moved = fakeSumm(["a1", "a2"], { a1: [leg], a2: [leg] });
    let reads = 0;
    moved.state.before = () => {
      if (++reads === 3) moved.state.legs.a1 = [];
    };
    const file = await pull(settles, undefined, { client: moved.client, now: T0 });
    assert.deepEqual(
      readSnapshot(file).legs.map((l) => l.actionId),
      ["a2"],
    );
  }));

test("a detail read over an hour ago is read again on resuming", () =>
  quiet(async () => {
    const stateDir = stateDirOf();
    const summ = fakeSumm(["a1", "a2"]);
    summ.state.before = (id) => {
      if (id === "a2") throw new Error("stopped");
    };
    await assert.rejects(pull(stateDir, undefined, { client: summ.client, now: T0 }), /stopped/);
    summ.state.before = () => {};
    summ.inspected.length = 0;
    await pull(stateDir, undefined, { client: summ.client, now: T0 + 2 * HOUR });
    assert.deepEqual(summ.inspected.sort(), ["a1", "a2"]);
  }));

test("a stopped pull is not resumed over a later write", () =>
  quiet(async () => {
    const stateDir = stateDirOf();
    const summ = fakeSumm(["a1", "a2"]);
    summ.state.before = (id) => {
      if (id === "a2") throw new Error("stopped");
    };
    await assert.rejects(pull(stateDir, undefined, { client: summ.client, now: T0 }), /stopped/);
    writeFileSync(
      join(stateDir, "apply-log.jsonl"),
      JSON.stringify({ call: "edit_transaction", time: new Date(T0 + 1000).toISOString() }) + "\n",
    );
    summ.state.before = () => {};
    summ.inspected.length = 0;
    const file = await pull(stateDir, undefined, { client: summ.client, now: T0 + 2000 });
    assert.deepEqual(summ.inspected.sort(), ["a1", "a2"]);
    assert.equal(readSnapshotFile(file).takenAt, new Date(T0 + 2000).toISOString());
  }));

test("a resumed pull that finishes last is the latest snapshot, though it started first", () =>
  quiet(async () => {
    const stateDir = stateDirOf();
    const summ = fakeSumm(["a1", "a2"]);
    summ.state.before = (id) => {
      if (id === "a2") throw new Error("stopped");
    };
    await assert.rejects(pull(stateDir, undefined, { client: summ.client, now: T0 }), /stopped/);
    summ.state.before = () => {};
    const other = await pull(stateDir, runDirOf(), { client: summ.client, now: T0 + 60_000 });
    const resumed = await pull(stateDir, undefined, { client: summ.client, now: T0 + 120_000 });
    assert.notEqual(other, resumed);
    assert.equal(latestSnapshot(stateDir), resumed);
    assert.equal(readSnapshotFile(resumed).takenAt, new Date(T0).toISOString());
  }));

test("a pull started in the second another finished keeps to its own file", () =>
  quiet(async () => {
    const stateDir = stateDirOf();
    const summ = fakeSumm(["a1"]);
    const first = await pull(stateDir, undefined, { client: summ.client, now: T0 });
    summ.inspected.length = 0;
    const second = await pull(stateDir, undefined, { client: summ.client, now: T0 });
    assert.deepEqual(summ.inspected, ["a1"]);
    assert.notEqual(first, second);
    assert.deepEqual([...readSnapshot(first).history.keys()], ["a1"]);
    assert.deepEqual([...readSnapshot(second).history.keys()], ["a1"]);
  }));

test("rangeOf covers the run's periods with a day's margin", () => {
  const range = rangeOf(
    [{ period: { from: "2023-07-01", to: "2024-06-30" } }, { period: { from: "2022-07-01", to: "2023-06-30" } }],
    "UTC",
  );
  assert.deepEqual([range.from, range.to], ["2022-07-01", "2024-06-30"]);
  assert.equal(range.after, Date.parse("2022-06-30T00:00:00Z"));
  assert.equal(range.before, Date.parse("2024-07-02T00:00:00Z"));
});

const HEADER =
  "Timestamp (UTC),Type,Base Currency,Base Amount,Quote Currency (Optional),Quote Amount (Optional),Fee Currency (Optional),Fee Amount (Optional),From (Optional),To (Optional),Blockchain (Optional),ID (Optional),Description (Optional)";
function runDirOf(): string {
  const dir = mkdtempSync(join(tmpdir(), "summ-sync-run-"));
  mkdirSync(join(dir, "csv"));
  writeFileSync(join(dir, "csv", "2023-07-01_2024-06-30_THOR_abc_Wallet.csv"), HEADER + "\n");
  return dir;
}

test("with a run, a pull asks for the run's range; --all asks for everything", () =>
  quiet(async () => {
    const runDir = runDirOf();
    const ranged = fakeSumm(["a1"]);
    const file = await pull(stateDirOf(), runDir, { client: ranged.client, now: T0 });
    const after = (f: unknown) => (JSON.stringify(f) ?? "").includes('"after"');
    assert.ok(ranged.filters.every(after));
    assert.deepEqual(
      [(readSnapshotFile(file).range as PullRange).from, readSnapshotFile(file).run],
      ["2023-07-01", resolve(runDir)],
    );
    const all = fakeSumm(["a1"]);
    const whole = await pull(stateDirOf(), runDir, { client: all.client, now: T0, all: true });
    assert.ok(!all.filters.some(after));
    assert.equal(readSnapshotFile(whole).range, null);
  }));

test("a different run or range does not resume another's stopped pull", () =>
  quiet(async () => {
    const stateDir = stateDirOf();
    const summ = fakeSumm(["a1", "a2"]);
    summ.state.before = (id) => {
      if (id === "a2") throw new Error("stopped");
    };
    await assert.rejects(pull(stateDir, undefined, { client: summ.client, now: T0 }), /stopped/);
    summ.state.before = () => {};
    summ.inspected.length = 0;
    await pull(stateDir, runDirOf(), { client: summ.client, now: T0 + HOUR });
    assert.deepEqual(summ.inspected.sort(), ["a1", "a2"]);
  }));

test("legsOf keeps when Summ created the leg", () => {
  const leg = { _id: "g", id: "tx", trade: "out", currency: "BTC", quantity: "1" };
  const legs = legsOf({
    action: {
      incoming: [],
      outgoing: [
        { ...leg, createdAt: "2026-02-01T00:00:00.000Z" },
        { ...leg, _id: "h" },
      ],
      fees: [],
    },
    history: [],
  } as never);
  assert.deepEqual(
    legs.map((l) => l.createdAt),
    ["2026-02-01T00:00:00.000Z", undefined],
  );
});

test("legsOf keeps a fee Summ holds on the leg itself, by its currency symbol or name", () => {
  const leg = (over: Record<string, unknown>) => ({
    _id: "g",
    id: "tx",
    trade: "out",
    currency: "BUSD-BD1",
    quantity: "100",
    ...over,
  });
  const legs = legsOf({
    action: {
      _id: "a1",
      outgoing: [
        leg({ feeQuantity: "0.000075", feeCurrency: "BNB" }),
        leg({ feeQuantity: 0.000075, feeCurrency: "x", feeCurrencyIdentifier: { symbol: "BNB" } }),
        leg({ feeQuantity: 0 }),
        leg({}),
      ],
    },
  } as never);
  assert.deepEqual(
    legs.map((l) => [l.feeQuantity, l.feeCurrency]),
    [
      [0.000075, "BNB"],
      [0.000075, "BNB"],
      [undefined, undefined],
      [undefined, undefined],
    ],
  );
});

test("a manual entry the config names has its action read, though nothing else needs it", () =>
  quiet(async () => {
    const stateDir = stateDirOf();
    writeFileSync(
      join(stateDir, "summ-sync.json"),
      JSON.stringify({
        managedSources: ["csv-source"],
        deleteManualEntries: [{ legId: "made", currency: "AAA", quantity: 1, reason: "why" }],
      }),
    );
    const { client, state } = fakeSumm(["a", "b"], { a: [], b: [{ _id: "made", quantity: 1 }] });
    state.sourceIds = ["a"];
    state.holders = { made: "b" };
    const file = await pull(stateDir, undefined, { client, now: T0 });
    assert.ok(readSnapshot(file).legs.some((l) => l.legId === "made"));
  }));

test("an import leg the config names to ignore has its action read, though nothing else needs it", () =>
  quiet(async () => {
    const stateDir = stateDirOf();
    writeFileSync(
      join(stateDir, "summ-sync.json"),
      JSON.stringify({
        managedSources: ["csv-source"],
        ignoreImportLegs: [{ legId: "dup", currency: "AAA", quantity: 1, reason: "why" }],
      }),
    );
    const { client, state } = fakeSumm(["a", "b"], { a: [], b: [{ _id: "dup", quantity: 1 }] });
    state.sourceIds = ["a"];
    state.holders = { dup: "b" };
    const file = await pull(stateDir, undefined, { client, now: T0 });
    assert.ok(readSnapshot(file).legs.some((l) => l.legId === "dup"));
  }));

test("an action holding a token Summ's import got wrong, or the token it is put right to, has its action read, though nothing else needs it", () =>
  quiet(async () => {
    const stateDir = stateDirOf();
    const { client, state, inspected, filters } = fakeSumm(["a", "b", "c"]);
    state.sourceIds = ["a"];
    state.currencyIds = ["b"];
    await pull(stateDir, undefined, { client, now: T0 });
    assert.deepEqual(inspected.sort(), ["a", "b"]);
    assert.ok(
      filters.some(
        (f) =>
          JSON.stringify(f) ===
          JSON.stringify({
            type: "or",
            rules: [
              { type: "txCurrency", value: ["terrausd-wormhole", "terrausd"] },
              { type: "feeCurrency", value: ["terrausd-wormhole", "terrausd"] },
            ],
          }),
      ),
    );
  }));

test("a made-up leg an apply left in place has its action read, so plan can see it; a leg gone is not an error", () =>
  quiet(async () => {
    const stateDir = stateDirOf();
    const skip = (leftLeg: string) =>
      JSON.stringify({ time: "2026-01-01T00:00:00Z", plan: "p", call: "skip", id: null, reason: "r", leftLeg });
    writeFileSync(join(stateDir, "apply-log.jsonl"), `${skip("made")}\n${skip("gone")}\n`);
    const { client, state } = fakeSumm(["a", "b"], { a: [], b: [{ _id: "made", quantity: 1 }] });
    state.sourceIds = ["a"];
    state.holders = { made: "b" };
    const file = await pull(stateDir, undefined, { client, now: T0 });
    assert.ok(readSnapshot(file).legs.some((l) => l.legId === "made"));
  }));

test("actionsSharingTxAcrossImports: actions sharing a tx hash whose legs were created more than a day apart", () => {
  const listed = (id: string, tx: string, legs: string[]) => ({
    tags: [],
    "Action ID": id,
    "Tx Hash": tx,
    "Transaction IDs": legs.map((l) => `\`${l}\``).join(", "),
  });
  const actions = [
    listed("a1", "0xAB", ["5ff000000000000000000001"]),
    listed("a2", "ab", ["664000000000000000000002", "664000000000000000000003"]),
    listed("b1", "cd", ["664000000000000000000004"]),
    listed("b2", "cd", ["664000010000000000000005"]),
    listed("c1", "ef", ["5ff000000000000000000006", "664000000000000000000007"]),
  ];
  assert.deepEqual(actionsSharingTxAcrossImports(actions).sort(), ["a1", "a2"]);
});

test("actionsHeldTwiceAcrossImports: same account, side and currency, close in time and amount, from two imports", () => {
  const listed = (id: string, date: string, over: Record<string, string>, legs: string[]) => ({
    tags: [],
    "Action ID": id,
    Date: date,
    "Action Category": "deposit",
    "Transaction IDs": legs.map((l) => `\`${l}\``).join(", "),
    ...over,
  });
  const to = { To: "Exchange A | rawAddress: exchange-a" };
  const from = { From: "Exchange A | rawAddress: exchange-a" };
  const actions = [
    // An API deposit and a CSV's copy an hour earlier, created years apart
    listed("api", "2024-03-01T10:00:00.000Z", { ...to, Incoming: "0.25 BTC (1.00)", "Tx Hash": "4242" }, [
      "5ff000000000000000000001",
    ]),
    listed("csv", "2024-03-01T09:00:00.000Z", { ...to, Incoming: "0.25 BTC (1.00)" }, ["664000000000000000000002"]),
    // A withdrawal whose amount includes its fee, and the CSV's without it
    listed("w-api", "2024-04-01T10:00:00.000Z", { ...from, Outgoing: "10.01 SOL (1.00)" }, [
      "5ff000000000000000000003",
    ]),
    listed("w-csv", "2024-04-01T10:00:00.000Z", { ...from, Outgoing: "10 SOL (1.00)" }, ["664000000000000000000004"]),
    // Two orders alike from one import
    listed("o1", "2024-05-01T10:00:00.000Z", { ...to, Incoming: "5 ETH (1.00)" }, ["5ff000000000000000000005"]),
    listed("o2", "2024-05-01T10:01:00.000Z", { ...to, Incoming: "5 ETH (1.00)" }, ["5ff000000000000000000006"]),
    // Two chain txs
    listed("c1", "2024-06-01T10:00:00.000Z", { ...to, Incoming: "7 LTC (1.00)", "Tx Hash": "a".repeat(64) }, [
      "5ff000000000000000000007",
    ]),
    listed("c2", "2024-06-01T10:00:00.000Z", { ...to, Incoming: "7 LTC (1.00)", "Tx Hash": "b".repeat(64) }, [
      "664000000000000000000008",
    ]),
    // A copy already set to ignore
    listed("i1", "2024-07-01T10:00:00.000Z", { ...to, Incoming: "3 DOT (1.00)" }, ["5ff000000000000000000009"]),
    {
      ...listed("i2", "2024-07-01T10:00:00.000Z", { ...to, Incoming: "3 DOT (1.00)" }, ["66400000000000000000000a"]),
      "Action Category": "ignoreIn",
    },
  ];
  assert.deepEqual(actionsHeldTwiceAcrossImports(actions).sort(), ["api", "csv", "w-api", "w-csv"]);
  // Two imports of one session (legs created minutes apart), and a small withdrawal whose fee is a fifth of it
  const more = [
    listed("s-api", "2024-08-01T10:00:00.000Z", { ...to, Incoming: "2 XMR (1.00)" }, ["664000000000000000000011"]),
    listed("s-csv", "2024-08-01T10:00:00.000Z", { ...to, Incoming: "2 XMR (1.00)" }, ["664000780000000000000012"]),
    listed("f-api", "2024-09-01T10:00:00.000Z", { ...from, Outgoing: "0.0012 ZEC (1.00)" }, [
      "664000000000000000000013",
    ]),
    listed("f-csv", "2024-09-01T10:00:00.000Z", { ...from, Outgoing: "0.001 ZEC (1.00)" }, [
      "664000780000000000000014",
    ]),
  ];
  assert.deepEqual(actionsHeldTwiceAcrossImports(more).sort(), ["f-api", "f-csv", "s-api", "s-csv"]);
});
