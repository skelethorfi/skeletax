import { after, before, describe, mock, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "child_process";
import fs from "fs-extra";
import os from "os";
import path from "path";
import { caseWallets, type Case, fillStore, runFolders, thorchainCases } from "./helpers/caseStore.ts";
import { ROW_IDS_FILE, txToCsv } from "../src/export/summ/csv/index.ts";
import { MANIFEST_FILE, SnapshotManifest } from "../src/sources/store/SnapshotManifest.ts";
import { SUMMARY_FILE } from "../src/cli/RunSummary.ts";
import { readCaseInput } from "../src/fixtures/GoldenCase.ts";
import { isOffChain } from "../packages/summ-sync/src/plan.ts";
import { readRun, rowProtocol } from "../packages/summ-sync/src/run.ts";

// The whole export, offline: a store made from the golden cases, the CLI run on it, then replayed
// (docs/specs/fixtures.md, End-to-end export)

const CLI = path.join(import.meta.dirname, "..", "src", "full-export.ts");
const CASES = path.join(import.meta.dirname, "cases");

// The CLI's output, or its error output when it fails
function exportCli(dir: string, ...args: string[]): { ok: boolean; output: string } {
  try {
    execFileSync(process.execPath, [CLI, ...args], { cwd: dir, stdio: "pipe", encoding: "utf8" });
    return { ok: true, output: "" };
  } catch (error: any) {
    return { ok: false, output: `${error.stdout}\n${error.stderr}` };
  }
}

// A CSV file's rows, without the header
function csvRows(file: string): string[] {
  return fs.readFileSync(file, "utf8").split("\n").slice(1);
}

// The rows a case's expected.yaml holds, as CSV lines
// A run's CSV files, by their path under csv/
function csvTree(run: string): string[] {
  return (fs.readdirSync(path.join(run, "csv"), { recursive: true }) as string[])
    .map((name) => name.split(path.sep).join("/"))
    .filter((name) => name.endsWith(".csv"))
    .sort();
}

function expectedLines(cases: Case[]): string[] {
  return cases.flatMap((c) => c.expected.map((row: any) => txToCsv({ ...row, timestamp: new Date(row.timestamp) })));
}

const sorted = (lines: string[]) => [...lines].sort();

describe("offline export of the golden cases", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tc-ct-offline-"));
  const { cases, skipped } = thorchainCases(CASES);
  const wallets = caseWallets(cases);
  // Yearly files over the years of the cases' rows (from before 2022-04, so Viewblock is read too)
  const years = cases.flatMap((c) => c.expected.map((row: any) => row.timestamp.slice(0, 4) as string)).sort();
  const config = {
    fromDate: `${years[0]}-01-01`,
    toDate: `${years[years.length - 1]}-12-31`,
    frequency: "yearly",
    outputPath: "output",
    storePath: "store",
    wallets,
  };
  let run: string;

  before(async () => {
    fs.writeJsonSync(path.join(dir, "config.json"), config);
    // The replay writes to its own folder, so its run can't take the first run's timestamp
    fs.writeJsonSync(path.join(dir, "replay.json"), { ...config, outputPath: "replayed" });
    const log = mock.method(console, "log", () => {});
    await fillStore(path.join(dir, "config.json"), cases, new Date());
    log.mock.restore();

    const result = exportCli(dir, "config.json", "--offline");
    assert.ok(result.ok, result.output);
    [run] = runFolders(path.join(dir, "output"));
  });

  after(() => fs.removeSync(dir));

  test("most cases share the store", () => {
    // Left out: duplicates of a case with prices, and anonymised Midgard cases whose placeholder txids clash
    assert.ok(cases.length >= 50, `${cases.length} cases, skipped ${skipped.join(", ")}`);
    assert.ok(skipped.length <= 15, `skipped ${skipped.join(", ")}`);
  });

  test("every source's cases are in the store: Midgard, Viewblock and TCY", () => {
    const count = (source: string) => cases.filter((c) => c.input.source === source).length;
    const skippedViewblock = skipped.filter((name) => readCaseInput(path.join(CASES, name)).source === "viewblock");

    assert.ok(count("midgard") >= 40, `${count("midgard")} Midgard cases`);
    // The anonymised Viewblock sends each get a hash of their own, so none clashes with another case
    assert.ok(count("viewblock") >= 3, `${count("viewblock")} Viewblock cases`);
    assert.deepEqual(skippedViewblock, []);
    assert.ok(count("tcy") >= 1, `${count("tcy")} TCY cases`);
  });

  test("all.csv holds every case's expected rows, and only those", () => {
    assert.deepEqual(sorted(csvRows(path.join(run, "csv", "all.csv"))), sorted(expectedLines(cases)));
  });

  test("each period's rows are in its all-<period> file and in their wallet's files", () => {
    const files = new Map<string, string[]>();
    const add = (name: string, row: any) =>
      files.set(name, [...(files.get(name) ?? []), txToCsv({ ...row, timestamp: new Date(row.timestamp) })]);

    for (const c of cases) {
      const protocol = c.input.protocol ?? "thorchain";

      for (const row of c.expected as any[]) {
        const year = row.timestamp.slice(0, 4);
        const period = `${year}-01-01_${year}-12-31`;
        const wallet = wallets.find((w) => w.address.toLowerCase() === row.wallet.toLowerCase())!;
        const name = (...protocolSegment: string[]) =>
          [period, wallet.blockchain, ...protocolSegment, wallet.address.slice(-5), wallet.name].join("_") + ".csv";
        const native = { THOR: "thorchain", MAYA: "maya" }[wallet.blockchain as string];
        add(`all-${period}.csv`, row);

        if (native) {
          add(`upload/${native}/${name()}`, row);
          continue;
        }

        add(`wallets/${name()}`, row);

        if (isOffChain(row)) {
          // summ-sync reads the protocol from the counterparty: the same as the exporter's
          assert.equal(rowProtocol({ from: row.from ?? "", to: row.to ?? "" }), protocol, row.id);
          const { feeAmount: _amount, feeCurrency: _currency, ...upload } = row;
          add(`upload/${protocol}/${name(protocol)}`, upload);
        }
      }
    }

    assert.deepEqual(csvTree(run), ["all.csv", ...files.keys()].sort());
    // The cases include an L1 wallet's LP token rows, one of them with the request's L1 gas
    const l1Uploads = [...files.keys()].filter((name) => /^upload\/thorchain\/.*_thorchain_/.test(name));
    assert.ok(l1Uploads.length > 0);
    assert.ok(
      cases.some((c) =>
        (c.expected as any[]).some((r) => r.type === "return-lp-token" && r.feeAmount && r.feeCurrency !== "RUNE"),
      ),
    );

    for (const [name, lines] of files) {
      assert.deepEqual(sorted(csvRows(path.join(run, "csv", name))), sorted(lines), name);
    }
  });

  test("summ-sync reads the run's wallet files: every row of a period once, the L1 upload copies left out", () => {
    const { rows } = readRun(run);
    const expected = cases.flatMap((c) => (c.expected as any[]).map((r) => r.id as string));
    assert.deepEqual(rows.map((r) => r.id).sort(), expected.sort());
  });

  test("summary.md reports the run", () => {
    const summary = fs.readFileSync(path.join(run, SUMMARY_FILE), "utf8");
    const rows = expectedLines(cases).length;

    assert.match(summary, /^# Run summary\n\n## Run\n/);
    assert.match(summary, /- Mode: offline; store .*store\n/);
    assert.match(summary, new RegExp(`- Total exported: ${rows}\n`));
    assert.match(summary, /- Snapshot: \d+ records from \d+ wallet lists\. Fetched: 0 new, 0 changed, 0 unchanged\./);
    // Every row is in a configured wallet's file, and no action failed or is unsupported
    // The one warning is of the anonymised unbond (bond/unbond), which pays more than its wallet's only bond
    assert.match(summary, /## Warnings \(1\)\n\n- WARN: 1 unbond\(s\) paid more RUNE than was bonded/);
    assert.doesNotMatch(summary, /## Failed actions/);
    assert.doesNotMatch(summary, /## Unsupported actions/);
    // The pending cases (a refund never paid, a pending loan open) and a failed send
    assert.match(summary, /## Not final \(status not success\) \(\d+\)/);
    // row-ids.csv, next to csv/: a line per row
    assert.equal(fs.readFileSync(path.join(run, ROW_IDS_FILE), "utf8").trim().split("\n").length - 1, rows);
  });

  test("snapshots.json names every list and record in the store, and only those", () => {
    const manifest = fs.readJsonSync(path.join(run, MANIFEST_FILE));
    const thorWallets = wallets.filter((w) => w.address.startsWith("thor1")).length;

    // Midgard for every wallet; Viewblock (the period starts before 2022-04), THORChain v1's txs (it covers 2022-04 to
    // the v1 chain's end) and TCY for THORChain wallets
    assert.equal(manifest.lists.length, wallets.length + 3 * thorWallets);
    assert.ok(manifest.records.length > cases.length);

    // The store holds what the sources read, and the offline run read it all
    const stored = (folder: string) =>
      fs
        .readdirSync(path.join(dir, "store", folder), { recursive: true, withFileTypes: true })
        .filter((entry) => entry.isFile())
        .map((entry) => path.relative(path.join(dir, "store"), path.join(entry.parentPath, entry.name)))
        .sort();
    assert.deepEqual(manifest.records.map((entry: any) => entry.file).sort(), stored("records"));
    assert.deepEqual(manifest.lists.map((entry: any) => entry.file).sort(), stored("lists"));

    assert.ok(manifest.records.every((entry: any) => entry.fetched === undefined));
    assert.ok(SnapshotManifest.load(run).findList("midgard", wallets[0].address));
  });

  test("a replay of the run writes the same files", () => {
    const result = exportCli(dir, "replay.json", "--replay", run);
    assert.ok(result.ok, result.output);
    const [replayed] = runFolders(path.join(dir, "replayed"));
    const names = csvTree(run);

    assert.deepEqual(csvTree(replayed), names);

    for (const name of [...names.map((name) => path.join("csv", name)), ROW_IDS_FILE, MANIFEST_FILE]) {
      assert.equal(fs.readFileSync(path.join(replayed, name), "utf8"), fs.readFileSync(path.join(run, name), "utf8"));
    }

    assert.match(fs.readFileSync(path.join(replayed, SUMMARY_FILE), "utf8"), /- Mode: replay of /);
  });

  test("an offline run fails on a record the store does not hold, and names it", () => {
    const store = path.join(dir, "store-missing");
    fs.copySync(path.join(dir, "store"), store);
    const [file] = fs
      .readdirSync(path.join(store, "records", "thornode"), { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile());
    fs.removeSync(path.join(file.parentPath, file.name));
    fs.writeJsonSync(path.join(dir, "missing.json"), { ...config, storePath: "store-missing", outputPath: "missing" });

    const result = exportCli(dir, "missing.json", "--offline");
    assert.equal(result.ok, false);
    assert.match(result.output, /Offline: nothing stored for thornode [0-9A-F]{64}/);
  });
});
