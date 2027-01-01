import { afterEach, beforeEach, describe, mock, test } from "node:test";
import assert from "node:assert/strict";
import fs from "fs-extra";
import os from "os";
import path from "path";
import { http } from "../src/sources/http.ts";
import { RecordStore } from "../src/sources/store/RecordStore.ts";
import { type BondMove, bondChanges, bondMoves, type BondRead } from "../src/sources/thorchain/BondChanges.ts";
import { BondService } from "../src/sources/thorchain/BondService.ts";

// Bond rewards at each churn (docs/specs/bond.md)

const WALLET = "thor1-provider";
const RUNE = 100_000_000;
const base = (rune: number) => BigInt(Math.round(rune * RUNE));
const at = (height: number) => `${1_900_000_000 + height}000000000`;

const move = (height: number, rune: number): BondMove => ({
  node: "node-a",
  height,
  date: at(height),
  txid: `T${height}`,
  amount: base(rune),
});

// Churns at every 100th block. bonds: RUNE by provider, the wallet's own first
const read = (height: number, ...bonds: number[]): BondRead => ({
  node: "node-a",
  height,
  date: at(height),
  churn: height % 100 === 0,
  previousChurn: Math.ceil(height / 100) * 100 - 100,
  providers: bonds.map((bond, i) => ({ address: i ? `thor1-other-${i}` : WALLET, bond: base(bond).toString() })),
});
const summary = (reads: BondRead[], moves: BondMove[]) =>
  bondChanges(reads, moves, WALLET).map(({ change, height, amount }) => [change, height, Number(amount) / RUNE]);

describe("bondChanges", () => {
  const bond = move(50, 1000);

  test("a rise at a churn is a reward, and nothing else is", () => {
    assert.deepEqual(summary([read(99, 1000), read(100, 1010), read(199, 1010), read(200, 1025)], [bond]), [
      ["reward", 100, 10],
      ["reward", 200, 15],
    ]);
  });

  test("the wallet's own bonds and unbonds are not rewards", () => {
    const moves = [bond, move(150, 500), move(160, -300)];

    assert.deepEqual(summary([read(99, 1000), read(100, 1010), read(160, 1210), read(199, 1210)], moves), [
      ["reward", 100, 10],
    ]);
  });

  test("a fall every provider shares is a loss; one of the wallet's alone is unexplained", () => {
    const before = [read(99, 1000, 4000), read(100, 1000, 4000)];

    assert.deepEqual(summary([...before, read(199, 800, 3200)], [bond]), [["loss", 199, 200]]);
    assert.deepEqual(summary([...before, read(199, 800, 4000)], [bond]), [["unexplained", 199, -200]]);
    // Gone, though the others lost as much: the operator's unbond
    assert.deepEqual(summary([...before, read(199, 0, 0)], [bond]), [["unexplained", 199, -1000]]);
  });

  test("a fall of a thousandth is a loss, whatever the other providers did", () => {
    assert.deepEqual(summary([read(99, 1000, 4000), read(100, 999, 4500)], [bond]), [["loss", 100, 1]]);
    assert.deepEqual(summary([read(99, 1000, 4000), read(100, 998, 4500)], [bond]), [["unexplained", 100, -2]]);
  });

  test("with no other provider, only a fall of up to a tenth is taken as a loss", () => {
    assert.deepEqual(summary([read(99, 1000), read(100, 900)], [bond]), [["loss", 100, 100]]);
    assert.deepEqual(summary([read(99, 1000), read(100, 899)], [bond]), [["unexplained", 100, -101]]);
  });

  test("tiny losses wait until they add up to 0.01 RUNE, or the bond is emptied", () => {
    const reads = [read(99, 1000), read(100, 999.996), read(199, 999.992), read(200, 999.988)];

    assert.deepEqual(summary(reads, [bond]), [["loss", 200, 0.012]]);
    assert.deepEqual(summary([...reads.slice(0, 2), read(150, 0)], [bond, move(150, -999.996)]), [
      ["loss", 150, 0.004],
      ["emptied", 150, 0],
    ]);
  });

  test("an unbond that leaves nothing empties the bond, though it paid less or others left too", () => {
    const [loss, emptied] = bondChanges(
      [read(99, 1000, 4000), read(100, 1000, 4000), read(150, 0, 0)],
      [bond, move(150, -950)],
      WALLET,
    );

    assert.deepEqual([loss.change, loss.amount], ["loss", base(50).toString()]);
    assert.deepEqual([emptied.change, emptied.unbond], ["emptied", "T150"]);
  });

  test("what changed before the unbond that emptied the bond is dated at it, however late the read", () => {
    const changes = bondChanges(
      [read(99, 1000), read(100, 999.996), read(900, 0)],
      [bond, move(150, -999.996)],
      WALLET,
    );

    assert.deepEqual(
      changes.map(({ change, height, date }) => [change, height, date]),
      [
        ["loss", 150, at(150)],
        ["emptied", 150, at(150)],
      ],
    );
  });

  test("a bond unbonded before any churn, for a little less, is a loss and emptied", () => {
    assert.deepEqual(summary([read(80, 0)], [bond, move(80, -950)]), [
      ["loss", 80, 50],
      ["emptied", 80, 0],
    ]);
  });

  test("the 1 RUNE taken from an operator's first bond is a loss", () => {
    assert.deepEqual(summary([read(99, 4)], [move(50, 5)]), [["loss", 99, 1]]);
  });

  test("a change over a churn that was not read is unread, whichever way it went", () => {
    assert.deepEqual(summary([read(99, 1000), read(299, 1020)], [bond]), [["unread", 299, 20]]);
    assert.deepEqual(summary([read(300, 980)], [bond]), [["unread", 300, -20]]);
  });

  test("an unread fall as small as the node's fees is minor", () => {
    const minor = (first: number, bonded = 1000) =>
      bondChanges([read(299, first)], [move(50, bonded)], WALLET).map(({ change, minor }) => [change, minor]);

    assert.deepEqual(minor(999), [["unread", true]]);
    assert.deepEqual(minor(4, 5), [["unread", true]]);
    assert.deepEqual(minor(998), [["unread", undefined]]);
    assert.deepEqual(minor(1001), [["unread", undefined]]);
  });

  test("a reward with no churn listed is still one, found at the next read", () => {
    const changes = bondChanges([read(99, 1000, 4000), read(100, 1000, 4000), read(199, 1010, 4040)], [bond], WALLET);

    assert.deepEqual(
      changes.map(({ change, height, unlisted }) => [change, height, unlisted]),
      [["reward", 199, true]],
    );
    // The others gave what the wallet gained: a REBOND
    assert.deepEqual(summary([read(99, 1000, 4000), read(100, 1000, 4000), read(199, 1010, 3990)], [bond]), [
      ["unexplained", 199, 10],
    ]);
  });

  test("RUNE a REBOND brought in is not a reward, though others bonded more meanwhile", () => {
    const before = [read(99, 1000, 4000), read(100, 1000, 4000)];

    assert.deepEqual(summary([...before, read(199, 1500, 4600)], [bond]), [["unexplained", 199, 500]]);
    // From before the first read
    assert.deepEqual(summary([read(99, 1500, 4600)], [bond]), [["unexplained", 99, 500]]);
  });

  test("an unbond with no listed bond before it gives no reward, whatever is left", () => {
    assert.deepEqual(summary([read(50, 600, 4000)], [move(50, -400)]), [["unexplained", 50, 1000]]);
    assert.deepEqual(summary([read(50, 0)], [move(50, -1000)]), [
      ["unexplained", 50, 1000],
      ["emptied", 50, 0],
    ]);
    // In a churn's block, and a bond that came back by REBOND after the wallet's own was emptied
    assert.deepEqual(summary([read(100, 600, 4000)], [move(100, -400)]), [["unexplained", 100, 1000]]);
    assert.deepEqual(summary([read(60, 0, 4000), read(150, 600, 4000)], [bond, move(60, -1000), move(150, -400)]), [
      ["emptied", 60, 0],
      ["unexplained", 150, 1000],
    ]);
  });

  test("a loss is compared with the others' whether it came before or after the wallet's bond in between", () => {
    const last = [read(99, 1000, 4000), read(100, 1000, 4000)];
    const moves = [bond, move(150, 9000)];

    assert.deepEqual(summary([...last, read(199, 9500, 3800)], moves), [["loss", 199, 500]]);
    assert.deepEqual(summary([...last, read(199, 9950, 3800)], moves), [["loss", 199, 50]]);
  });

  test("a loss soon after bonding again to an emptied bond", () => {
    const reads = [read(60, 0, 4000), read(199, 990, 3960)];

    assert.deepEqual(summary(reads, [bond, move(60, -1000), move(150, 1000)]), [
      ["emptied", 60, 0],
      ["loss", 199, 10],
    ]);
  });

  test("a later read changes nothing found before it", () => {
    const reads = [read(99, 1000), read(100, 1010), read(199, 1009.996), read(200, 1020), read(299, 1019.99)];
    const all = bondChanges(reads, [bond], WALLET);

    reads.forEach((_, i) => {
      const some = bondChanges(reads.slice(0, i + 1), [bond], WALLET);
      assert.deepEqual(some, all.slice(0, some.length));
    });
  });
});

describe("bondMoves", () => {
  test("lists the wallet's own successful bonds and unbonds, oldest first", () => {
    const action = (type: string, height: number, { memo = "", status = "success", address = WALLET } = {}) => {
      const coins = [{ asset: "THOR.RUNE", amount: "500" }];
      return {
        type,
        status,
        height: `${height}`,
        date: at(height),
        in: [{ address, txID: `T${height}`, coins: type === "bond" ? coins : [] }],
        out: type === "bond" ? [] : [{ address: "thor1-module", txID: "", coins }],
        metadata: { bond: { memo, nodeAddress: "node-a" } },
      } as any;
    };
    const moves = bondMoves(
      [
        action("unbond", 9, { memo: `UNBOND:node-a:500:${WALLET.toUpperCase()}` }),
        action("unbond", 8, { memo: "UNBOND:node-a:500:thor1-other" }),
        action("bond", 7, { status: "pending" }),
        action("bond", 6, { address: "thor1-other" }),
        action("bond", 5),
        action("swap", 4),
      ],
      WALLET,
    );

    assert.deepEqual(
      moves.map(({ height, amount }) => [height, amount]),
      [
        [5, 500n],
        [9, -500n],
      ],
    );
  });
});

describe("BondService", () => {
  const churns = [100, 200, 300, 400];

  beforeEach(() => mock.method(console, "log", () => {}));
  afterEach(() => mock.restoreAll());

  // A node whose wallet bond is `bondAt(height)`, and that serves no height below `from`
  function fake(bondAt: (height: number) => number, from = 0, list = churns) {
    return mock.method(http, "get", async (url: string) => {
      if (url.endsWith("/v2/churns")) {
        return { data: [...list].reverse().map((height) => ({ height: `${height}`, date: at(height) })) };
      }

      const height = Number(/\/node\/node-a\?height=(\d+)$/.exec(url)![1]);

      if (height < from) {
        const message = `failed to load state at height ${height}; no commit info found (latest height: 999): not found`;
        throw Object.assign(new Error("500"), { response: { status: 500, data: { code: 2, message, details: [] } } });
      }

      return {
        data: { bond_providers: { providers: [{ bond_address: WALLET, bond: base(bondAt(height)).toString() }] } },
      };
    });
  }
  const heights = (get: ReturnType<typeof fake>) =>
    get.mock.calls.flatMap(({ arguments: [url] }) => /height=(\d+)$/.exec(url)?.[1] ?? []).map(Number);
  const root = () => fs.mkdtempSync(path.join(os.tmpdir(), "tct-bond-service-"));

  test("reads the block before each churn, the churn, and each unbond, until the bond is empty", async () => {
    const get = fake((height) => (height < 250 ? 1000 : 0));
    const reads = await new BondService(new RecordStore(root())).getReads(WALLET, [move(150, 1000), move(250, -1000)]);

    assert.deepEqual(heights(get), [199, 200, 250]);
    assert.deepEqual(
      reads.map(({ height, churn, previousChurn }) => [height, churn, previousChurn]),
      [
        [199, false, 100],
        [200, true, 100],
        [250, false, 200],
      ],
    );
  });

  test("a later run reads only the new churns, and an offline one none", async () => {
    const dir = root();
    fake(() => 1000, 0, [100, 200]);
    await new BondService(new RecordStore(dir)).getReads(WALLET, [move(150, 1000)]);
    mock.restoreAll();
    mock.method(console, "log", () => {});

    // The first heights are no longer served by now, but stored
    const get = fake(() => 1000, 250);
    const reads = await new BondService(new RecordStore(dir)).getReads(WALLET, [move(150, 1000)]);
    assert.deepEqual(heights(get), [299, 300, 399, 400]);
    assert.equal(reads.length, 6);

    const calls = get.mock.callCount();
    const offline = new BondService(new RecordStore(dir, { offline: true }));
    assert.deepEqual(await offline.getReads(WALLET, [move(150, 1000)]), reads);
    assert.equal(get.mock.callCount(), calls);
  });

  test("heights no longer served are left out, which bondChanges reports as unread", async () => {
    fake((height) => 1000 + Math.floor(height / 100), 250);
    const moves = [move(50, 1000)];
    const reads = await new BondService(new RecordStore(root())).getReads(WALLET, moves);

    assert.deepEqual(
      reads.map(({ height }) => height),
      [299, 300, 399, 400],
    );
    assert.deepEqual(summary(reads, moves), [
      ["unread", 299, 2],
      ["reward", 300, 1],
      ["reward", 400, 1],
    ]);
  });

  test("a gateway with no server for the oldest blocks doesn't serve them", async () => {
    fake(() => 1000);
    const served = http.get;
    mock.method(http, "get", async (url: string) => {
      if (/height=(99|100)$/.test(url)) {
        const data = "No archive nodes configured for this chain";
        throw Object.assign(new Error("503"), { response: { status: 503, data } });
      }

      return served(url);
    });
    const reads = await new BondService(new RecordStore(root())).getReads(WALLET, [move(50, 1000)]);

    assert.deepEqual(
      reads.map(({ height }) => height),
      [199, 200, 299, 300, 399, 400],
    );
  });

  test("a reply without the node's bonds is an error, not an empty bond", async () => {
    mock.method(http, "get", async (url: string) => ({
      data: url.endsWith("/v2/churns") ? [{ height: "100", date: at(100) }] : {},
    }));

    await assert.rejects(
      new BondService(new RecordStore(root())).getReads(WALLET, [move(50, 1000)]),
      /has no bond_providers/,
    );
  });

  test("a reply from another block is an error, and is not stored", async () => {
    const dir = root();
    const reply = (block: (height: number) => number) =>
      mock.method(http, "get", async (url: string) => {
        if (url.endsWith("/v2/churns")) {
          return { data: [{ height: "100", date: at(100) }] };
        }

        const height = block(Number(/height=(\d+)$/.exec(url)![1]));
        return {
          data: { bond_providers: { providers: [{ bond_address: WALLET, bond: base(height).toString() }] } },
          headers: { "grpc-metadata-x-cosmos-block-height": `${height}` },
        };
      });
    const getReads = () => new BondService(new RecordStore(dir)).getReads(WALLET, [move(50, 99)]);

    reply((height) => (height === 100 ? 999 : height));
    await assert.rejects(getReads(), { name: "FetchError", message: /at block 100 is from block 999/ });

    mock.restoreAll();
    mock.method(console, "log", () => {});
    const get = reply((height) => height);
    assert.deepEqual(
      (await getReads()).map(({ height, providers }) => [height, providers[0].bond]),
      [
        [99, base(99).toString()],
        [100, base(100).toString()],
      ],
    );
    assert.deepEqual(heights(get as ReturnType<typeof fake>), [100]);
  });

  test("--refetch-all keeps a stored read that is no longer served", async () => {
    const dir = root();
    fake(() => 1000);
    const reads = await new BondService(new RecordStore(dir)).getReads(WALLET, [move(150, 1000)]);
    mock.restoreAll();
    mock.method(console, "log", () => {});
    fake(() => 1000, 250);

    assert.deepEqual(
      await new BondService(new RecordStore(dir, { fetch: "all" })).getReads(WALLET, [move(150, 1000)]),
      reads,
    );
  });
});
