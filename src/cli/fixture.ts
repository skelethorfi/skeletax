import fs from "fs-extra";
import os from "os";
import path from "path";
import { type Action, Configuration, DefaultApi } from "@xchainjs/xchain-midgard";
import { THORNODE_V1_LAST_HEIGHT, ThornodeService } from "../sources/thorchain/ThornodeService.ts";
import { atBlockTime, ThornodeV1 } from "../sources/thorchain/ThornodeV1.ts";
import { selectSends, VIEWBLOCK_SENDS_BEFORE } from "../sources/RawBundle.ts";
import type { ViewblockTx } from "../sources/viewblock/index.ts";
import { RecordStore } from "../sources/store/RecordStore.ts";
import { MayanodeService } from "../sources/maya/MayanodeService.ts";
import { CosmosTxService } from "../sources/thorchain/CosmosTxService.ts";
import { EvmReceipts } from "../sources/evm/EvmReceipts.ts";
import { TcyClaimService } from "../sources/tcy/TcyClaimService.ts";
import { Viewblock } from "../sources/viewblock/index.ts";
import { MidgardService } from "../sources/thorchain/MidgardService.ts";
import { MidgardSource, ThornodeV1Source } from "../sources/Source.ts";
import { BondService } from "../sources/thorchain/BondService.ts";
import { type BondChange, bondMoves } from "../sources/thorchain/BondChanges.ts";
import { PriceSource } from "../sources/Prices.ts";
import { DefiLlamaService } from "../sources/defillama/DefiLlamaService.ts";
import { http } from "../sources/http.ts";
import { execFileSync } from "child_process";
import { anonymiseCase, findSurvivors, getTokens } from "../fixtures/Anonymise.ts";
import {
  ACTIVITY_FILE,
  EXPECTED_FILE,
  formatRows,
  type GoldenCaseInput,
  INPUT_FILE,
  caseBundles,
  readCaseInput,
  runCaseLayers,
  toCaseInput,
  toPlainActivity,
  writeCaseActivities,
  writeCaseExpected,
} from "../fixtures/GoldenCase.ts";
import { getPrivateDir, mask, PrivateData } from "../fixtures/PrivateData.ts";
import { describeShape, getActionIds, getActionShape } from "../fixtures/Shape.ts";
import { findSimilar, type Match, searchRange } from "../fixtures/Similar.ts";
import { getProtocol, type Protocol, THORCHAIN } from "../domain/Protocol.ts";

// Workflow for adding a golden test case without leaking private data:
//
// Set TCT_PRIVATE_DIR to a folder outside the repo holding your own configs and caches,
// so the tool can refuse to write cases containing your addresses or txids.
//
//   fetch <txid>                 save a (possibly private) tx into the private folder (or --out)
//   similar <input.json>         find public txs with the same shape
//   add <txid> <group/name>      fetch a public tx into test/cases (refuses private data)
//   bond <wallet> <node> <group/name>  a public wallet's bond on a node, read at each churn, into test/cases
//   anonymise <input.json> <group/name>   fallback: anonymised copy of a private tx
//   show <case-dir> [--write]    print the mapped rows; --write saves expected.yaml after review
//
// fetch, similar and add take --protocol maya for Maya Protocol txs (default thorchain).

const REPO_DIR = path.resolve(import.meta.dirname, "../..");

// Written next to an anonymised case. The owner's pre-commit hook blocks committing anything in the case's
// folder while it exists, and CI fails on it: a fresh reviewer deletes it once the case is checked.
const REVIEW_MARKER = "TO-REVIEW.md";
const REVIEW_CHECKLIST = `# To review: anonymised case

This case was anonymised from a private transaction. Before it is committed, a fresh reviewer (a
new agent, or the owner) checks it, reporting only counts, field names and shapes, never private values:

1. No token of the original survives (\`npm run fixture -- anonymise\` already refuses if one does).
2. No number or name in the case appears in the private store or private-denylist.txt.
3. Nothing else narrows the search on-chain: asset pair, an aggregator's delivered token, action or
   contract type, memo layout, output count, a height other than 1000000 or a pool in frozenPools (each bounds when
   the tx was), anything unusual.
4. The case maps to the same row types and issues as the original; a difference is a rule doing arithmetic on
   amounts that ranking breaks (docs/specs/fixtures.md), to fix in Anonymise.ts before committing.
5. No test value written alongside it comes from the private transaction.

Delete this file once the review finds nothing (or after fixing what it found).
`;
const CASES_DIR = path.join(REPO_DIR, "test/cases");

// Tokens already public: in the repo's tracked code, docs and tests
function getPublicTokens(): Set<string> {
  const files = execFileSync("git", ["ls-files", "src", "docs", "test"], { cwd: REPO_DIR, encoding: "utf8" })
    .split("\n")
    .filter(Boolean);
  const tokens = new Set<string>();
  files.forEach((file) => getTokens(fs.readFileSync(path.join(REPO_DIR, file), "utf8"), tokens));
  return tokens;
}
const midgardFor = (protocol: Protocol) =>
  new DefaultApi(new Configuration({ basePath: protocol.midgardUrl }), protocol.midgardUrl, http);

async function fetchInput(txid: string, protocol: Protocol, index?: number): Promise<GoldenCaseInput> {
  const response = await midgardFor(protocol).getActions(undefined, txid);
  const actions = response.data.actions;

  if (actions.length === 0 && protocol.id === THORCHAIN.id) {
    return fetchV1Input(txid);
  }

  if (actions.length === 0) {
    throw new Error(`no Midgard action for txid ${mask(txid)}`);
  }

  if (actions.length > 1 && index === undefined) {
    actions.forEach((action, i) => console.error(`  [${i}] ${describeShape(getActionShape(action))}`));
    throw new Error(`${actions.length} actions for this txid; choose one with --index`);
  }

  const action = actions[index ?? 0];
  // The exporter's bundle builder; related txs go to a throwaway store, as the tx may be anyone's
  const store = new RecordStore(fs.mkdtempSync(path.join(os.tmpdir(), "tc-ct-fixture-")));
  const viewblock = new Viewblock(store);
  const source = new MidgardSource(
    protocol,
    new MidgardService(store, `${protocol.id}-midgard`, protocol.midgardUrl),
    new ThornodeService(store),
    new CosmosTxService(store),
    [],
    undefined,
    protocol.nodeUrl ? new MayanodeService(store, protocol.nodeUrl) : undefined,
    { viewblock, evm: new EvmReceipts(store) },
    new TcyClaimService(store),
  );
  // USD prices of its legs (docs/specs/prices.md), so the case maps with referencePrices = 'all' too
  const midgards = new Map([[THORCHAIN.id, new MidgardService(store)]]);
  if (protocol.id !== THORCHAIN.id) {
    midgards.set(protocol.id, new MidgardService(store, `${protocol.id}-midgard`, protocol.midgardUrl));
  }
  const prices = new PriceSource(midgards, new DefiLlamaService(store));
  const bundle = await prices.add(await source.bundle(action, action.in[0]?.address ?? "", actions));

  // A run carries on without what Viewblock could not give; a golden case must not
  if (viewblock.warnings().length) {
    throw new Error(viewblock.warnings().join("\n"));
  }

  return toCaseInput(bundle, describeShape(getActionShape(action)));
}

// A wallet's bonds and unbonds on one node, and the node read around each churn since its first bond, as a run with
// accruedBondRewards = "income-at-each-churn" reads them (docs/specs/bond.md), with the USD price of each change.
// THORNode serves only recent blocks, so the wallet's first bond there must be recent too.
async function fetchBondInput(wallet: string, node: string): Promise<GoldenCaseInput> {
  const store = new RecordStore(fs.mkdtempSync(path.join(os.tmpdir(), "tc-ct-fixture-")));
  const midgard = new MidgardService(store);
  const bondActions = (await midgard.getActions(wallet)).filter(
    (action) => ["bond", "unbond"].includes(action.type) && (action.metadata as any).bond?.nodeAddress === node,
  );
  const moves = bondMoves(bondActions, wallet);

  if (moves.length === 0) {
    throw new Error(`${mask(wallet)} has no bond on ${mask(node)}`);
  }

  const bondReads = await new BondService(store).getReads(wallet, moves);

  const input: GoldenCaseInput = {
    description: `A wallet's bond on a node, read at each churn, accruedBondRewards = income-at-each-churn`,
    source: "thornode-bond",
    wallet,
    bondReads,
    bondActions,
  };
  const prices = new PriceSource(new Map([[THORCHAIN.id, midgard]]), new DefiLlamaService(store));
  const bondUsdPrices: Record<string, Record<string, string>> = {};
  const bundles = caseBundles(input);

  if (bundles.length === 0) {
    throw new Error(
      "the reads give no reward or loss row: no churn read since the bond (THORNode serves only about 50 days, so choose a wallet whose first bond is recent), or its changes were too small for a row",
    );
  }

  if (bundles.some((bundle) => (bundle.data as BondChange).change === "unread")) {
    console.warn("Note: some churns are no longer served, so the case has a gap (an unread change)");
  }

  for (const bundle of bundles) {
    const { usdPrices } = await prices.add(bundle);
    if (usdPrices) bondUsdPrices[(bundle.data as BondChange).height] = usdPrices;
  }

  return { ...input, bondUsdPrices };
}

// A THORChain v1 tx Midgard does not list (docs/specs/sends.md, Txs Midgard omits), as the exporter gives it: the
// signer's v1 txs through ThornodeV1Source and selectSends (a withdrawal with the pending add it pays back), at their
// blocks' times. Unlike a run, it reads no Midgard list, so an add Midgard lists (one completed later) can still pair:
// check a pair's add against Midgard before saving the case
async function fetchV1Input(txid: string): Promise<GoldenCaseInput> {
  const store = new RecordStore(fs.mkdtempSync(path.join(os.tmpdir(), "tc-ct-fixture-")));
  const v1 = new ThornodeV1(store);
  const tx = await v1.fetchTx(txid).catch((error) => {
    if (error?.response?.status === 404) {
      return undefined;
    }

    throw error;
  });

  if (!tx?.hash || tx.height > THORNODE_V1_LAST_HEIGHT) {
    throw new Error(`no Midgard action for txid ${mask(txid)}, and no THORChain v1 tx`);
  }

  const bundles = await new ThornodeV1Source(v1).bundlesFor(tx.signer);
  const bundle = selectSends(bundles).bundles.find((b) => (b.data as ViewblockTx).hash === tx.hash);

  // A case must not be made from a list the archive could not give whole
  if (v1.warnings().length) {
    throw new Error(v1.warnings().join("\n"));
  }

  if (!bundle) {
    throw new Error(
      tx.timestamp < VIEWBLOCK_SENDS_BEFORE
        ? `the THORChain v1 tx ${mask(txid)} is before ${VIEWBLOCK_SENDS_BEFORE}, which runs read from Viewblock (docs/specs/sends.md)`
        : `the THORChain v1 tx ${mask(txid)} gives no rows (docs/specs/sends.md, Txs Midgard omits)`,
    );
  }

  for (const each of [bundle.data as ViewblockTx, ...(bundle.pendingAdd ? [bundle.pendingAdd] : [])]) {
    const block = await v1.getBlockTime(each.height);

    if (!block) {
      throw new Error(v1.warnings().join("\n"));
    }

    atBlockTime(each, Date.parse(block.time));
  }

  const data = bundle.data as ViewblockTx;
  return toCaseInput(
    bundle,
    `A THORChain v1 tx Midgard does not list: ${data.types.join(" ")}, memo ${tx.memo || "(none)"}`,
  );
}

// Most pages take Midgard about 1 s, but some of contract actions 30 s or more: another start is quicker than waiting
const PAGE_TIMEOUT_MS = 15_000;
const SEARCH_MINUTES = 10;

async function searchSimilar(input: GoldenCaseInput, pages: number, privateData: PrivateData): Promise<Match[]> {
  const protocol = getProtocol(input.protocol);
  const midgard = midgardFor(protocol);
  const target = input.data as Action;
  const { type, inAssets } = getActionShape(target);
  const tip = Number((await midgard.getHealth()).data.lastAggregated.height);
  const range = searchRange(protocol, type, Number(target.height), tip);
  const end = Date.now() + SEARCH_MINUTES * 60_000;
  console.log(
    `Searching blocks ${range.from} to ${range.until - 1} from random starts, up to ${pages} pages or ${SEARCH_MINUTES} minutes`,
  );

  return findSimilar(target, range, {
    count: 5,
    pages,
    isPrivate: (action) => getActionIds(action).some((id) => privateData.isPrivate(id)),
    // Midgard's token is a 64-bit integer, past what a JS number holds exactly: it is passed on as the string Midgard
    // returned, though the client types it as a number.
    // (Querying by height is fast; by timestamp it times out on the Liquify gateway. It gives the blocks below it.)
    getPage: async (height, token) => {
      const { data } = await midgard.getActions(
        undefined,
        undefined,
        type === "contract" ? undefined : inAssets[0]?.[0],
        type,
        undefined,
        undefined,
        50,
        undefined,
        token as unknown as number,
        undefined,
        token ? undefined : height + 1,
        undefined,
        undefined,
        undefined,
        { timeout: PAGE_TIMEOUT_MS },
      );
      return { actions: data.actions, nextPageToken: data.meta.nextPageToken || undefined };
    },
    onError: (error) => console.error(`  a search failed, trying another start: ${error.message}`),
    expired: () => Date.now() >= end,
  });
}

function assertNoPrivateData(input: GoldenCaseInput, privateData: PrivateData) {
  const found = privateData.findIn(JSON.stringify(input));

  if (found.length > 0) {
    found.forEach((value) => console.error(`  private: ${mask(value)}`));
    throw new Error("refusing to write a test case containing private data");
  }
}

function writeCase(name: string, input: GoldenCaseInput) {
  const dir = path.join(CASES_DIR, name);

  if (fs.existsSync(path.join(dir, INPUT_FILE))) {
    throw new Error(`case already exists: ${path.relative(process.cwd(), dir)}`);
  }

  fs.outputJsonSync(path.join(dir, INPUT_FILE), input, { spaces: 2 });
  console.log(`Wrote ${path.relative(process.cwd(), path.join(dir, INPUT_FILE))}`);
  show(dir, false);
}

function show(dir: string, write: boolean) {
  const { activities, rows } = runCaseLayers(readCaseInput(dir));

  if (activities.length) {
    console.log(`# ${ACTIVITY_FILE}\n${formatRows(activities.map(toPlainActivity))}\n# ${EXPECTED_FILE}`);
  }

  console.log(formatRows(rows));

  if (write) {
    if (activities.length) {
      writeCaseActivities(dir, activities);
      console.log(`Wrote ${path.relative(process.cwd(), path.join(dir, ACTIVITY_FILE))}`);
    }

    writeCaseExpected(dir, rows);
    console.log(`Wrote ${path.relative(process.cwd(), path.join(dir, EXPECTED_FILE))}`);
  } else {
    console.log(
      `\nReview ${activities.length ? "the activities and " : ""}these rows against the spec. If they are right: npm run fixture -- show ${path.relative(process.cwd(), dir)} --write`,
    );
  }
}

function getFlag(args: string[], name: string): string | undefined {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
}

async function main() {
  const [command, ...args] = process.argv.slice(2);
  const positional = args.filter(
    (arg, i) => !arg.startsWith("--") && !(i > 0 && args[i - 1].startsWith("--") && args[i - 1] !== "--write"),
  );
  const index = getFlag(args, "--index");
  const protocol = getProtocol(getFlag(args, "--protocol"));
  const privateData = PrivateData.load();

  if (["add", "anonymise", "similar"].includes(command) && !getPrivateDir()) {
    console.error("Warning: TCT_PRIVATE_DIR is not set, so cases are not checked for your own addresses and txids.");
  }

  switch (command) {
    case "fetch": {
      const [txid] = positional;
      const input = await fetchInput(txid, protocol, index === undefined ? undefined : Number(index));
      const privateDir = getPrivateDir();
      const out = getFlag(args, "--out") ?? (privateDir && path.join(privateDir, "fixtures", txid, INPUT_FILE));

      if (!out) {
        throw new Error(
          "set TCT_PRIVATE_DIR or pass --out <file>; fetched txs may be private, so they are not written into the repo",
        );
      }

      fs.outputJsonSync(out, input, { spaces: 2 });
      console.log(`${input.description}\nWrote ${out}`);
      break;
    }
    case "similar": {
      const [file] = positional;
      const input: GoldenCaseInput = fs.readJSONSync(file);

      if (input.source !== "midgard") {
        throw new Error(`similar searches Midgard, and this case is from another source: ${input.source}`);
      }

      console.log(`Looking for: ${describeShape(getActionShape(input.data as Action))}`);
      const matches = await searchSimilar(input, Number(getFlag(args, "--pages") ?? 40), privateData);

      for (const { action, fields } of matches) {
        const time = new Date(Number(BigInt(action.date) / 1_000_000n)).toISOString();
        console.log(`${time} ${action.in[0]?.txID}${fields.length ? `  fields differ: ${fields.join(" ")}` : ""}`);
      }

      if (matches.length === 0) {
        console.log(
          "No public tx with the same shape found. Run it again, which tries other starts, or use anonymise.",
        );
      }
      break;
    }
    case "add": {
      const [txid, name] = positional;

      if (privateData.isPrivate(txid)) {
        throw new Error("that txid is private; use similar or anonymise");
      }

      const input = await fetchInput(txid, protocol, index === undefined ? undefined : Number(index));
      assertNoPrivateData(input, privateData);
      writeCase(name, input);
      break;
    }
    case "bond": {
      const [wallet, node, name] = positional;

      if (privateData.isPrivate(wallet) || privateData.isPrivate(node)) {
        throw new Error("that wallet or node is private; choose someone else's");
      }

      const input = await fetchBondInput(wallet, node);
      assertNoPrivateData(input, privateData);
      writeCase(name, input);
      break;
    }
    case "anonymise": {
      const [file, name] = positional;
      const original: GoldenCaseInput = fs.readJSONSync(file);
      if (fs.existsSync(path.join(CASES_DIR, name, INPUT_FILE))) {
        throw new Error(`case already exists: test/cases/${name}; move its folder aside to anonymise it again`);
      }
      const { input, note } = anonymiseCase(original);
      if (note) console.warn(`Note: ${note}`);
      input.description = `${input.description} (anonymised)`;
      assertNoPrivateData(input, privateData);

      // Anything of the original that is still there and not already public could identify it
      const survivors = findSurvivors(original, input, getPublicTokens());

      if (survivors.length > 0) {
        survivors.forEach((token) => console.error(`  kept: ${mask(token)}`));
        throw new Error(
          `refusing to write: ${survivors.length} values of the original survive anonymising; extend src/fixtures/Anonymise.ts or edit the case by hand`,
        );
      }

      fs.outputFileSync(
        path.join(CASES_DIR, name, REVIEW_MARKER),
        note ? `${REVIEW_CHECKLIST}\nNote: ${note}\n` : REVIEW_CHECKLIST,
      );
      console.log(
        `Wrote ${path.relative(process.cwd(), path.join(CASES_DIR, name, REVIEW_MARKER))}: the case can't be committed until a fresh review deletes it`,
      );

      writeCase(name, input);
      break;
    }
    case "show": {
      const [dir] = positional;
      show(path.resolve(dir), args.includes("--write"));
      break;
    }
    default:
      console.log("usage: npm run fixture -- <fetch|similar|add|bond|anonymise|show> ...  (see src/fixtures/cli.ts)");
      process.exitCode = 1;
  }
}

main().catch((error) => {
  console.error(`Error: ${error.message}`);
  process.exit(1);
});
