// pull: a snapshot of Summ's state, never patched afterwards (spec: docs/specs/summ-sync.md, State dir).
//
//   <state dir>/snapshots/<time>.details.jsonl   every action detail read, one line each, appended as it is read,
//                                                so a stopped pull resumes and each pull's state stays on record
//   <state dir>/snapshots/<time>.json            the counts and one entry per listed action; written last, so its
//                                                existence means the pull finished and its checks passed
//
// Every detail is read on every pull: an action can change and keep its id. The range defaults to the run's periods.

import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync } from "node:fs";
import { join, resolve } from "node:path";
import { nextDay, startOfDay } from "./dates.ts";
import { isWriteLine, readLogLines } from "./journal.ts";
import { McpClient } from "./mcp.ts";
import { writeChanges } from "./changes.ts";
import { chainTxid, CORRECTED_IDS, MISIDENTIFIED_IDS, matchesOwnLegs } from "./plan.ts";
import {
  FormatChanged,
  isLegAbsent,
  type ListedAction,
  parseActions,
  parseCollateralAsNonTaxable,
  parseDetail,
  parsePage,
  parsePageHeader,
} from "./parse.ts";
import { readLeftLegs } from "./state.ts";
import { type Config, extraDirsOf, loadConfig } from "./config.ts";
import { checkRunTimezone, periodsOf, readRun, type Row, type RunFile } from "./run.ts";
import {
  detailsFile,
  legsOf,
  normaliseTxid,
  type PullRange,
  readDetails,
  type SnapshotEntry,
  writeSnapshot,
} from "./snapshot.ts";

const PAGE_SIZE = 250;
const DAY_MS = 86_400_000;
/** Lists until two rounds in a row agree; beyond this Summ is not settling. */
const MAX_ROUNDS = 5;
/** A stopped pull older than this starts afresh. */
const RESUME_MS = DAY_MS;
/** A detail read longer ago than this is read again on resuming: an edit can keep its id. */
const FRESH_MS = 3_600_000;

type Client = Pick<McpClient, "connect" | "callTool">;

async function queryAll(client: Client, filter?: Record<string, unknown>): Promise<string[]> {
  const pages: string[] = [];
  for (let page = 1; ; page++) {
    const text = await client.callTool("query_summ_transactions", {
      count: PAGE_SIZE,
      page,
      sort: "oldestFirst",
      includeHidden: true,
      ...(filter ? { filter } : {}),
    });
    pages.push(text);
    const { header } = parsePage(text);
    process.stdout.write(`\r  page ${header.page}/${header.pages} (${header.total} total)   `);
    if (header.page >= header.pages) break;
  }
  process.stdout.write("\n");
  return pages;
}

/**
 * The listed actions that share a tx hash with another listed action whose legs were created more than a day apart:
 * where a later import may have added a tx again. The listing gives each action's leg ids, which hold their
 * creation time.
 */
export function actionsSharingTxAcrossImports(actions: ListedAction[]): string[] {
  const created = (a: ListedAction) =>
    (String(a["Transaction IDs"] ?? "").match(/[0-9a-f]{24}/gi) ?? []).map((id) => parseInt(id.slice(0, 8), 16));
  const byTx = new Map<string, ListedAction[]>();
  for (const a of actions) {
    const tx = typeof a["Tx Hash"] === "string" ? normaliseTxid(a["Tx Hash"]) : "";
    if (tx) byTx.set(tx, [...(byTx.get(tx) ?? []), a]);
  }
  const ids: string[] = [];
  for (const same of byTx.values()) {
    if (new Set(same.map((a) => a["Action ID"])).size < 2) continue;
    const times = same.flatMap(created);
    if (times.length && Math.max(...times) - Math.min(...times) > 24 * 60 * 60)
      ids.push(...same.map((a) => a["Action ID"] as string));
  }
  return ids;
}

/**
 * The listed actions that may hold one event another import holds too (spec: One event from two imports): pairs with
 * the same account (raw address), side and currency, within two hours, quantities within 25% (an amount may include
 * its fee, a large share of a small withdrawal; plan checks exactly), no tx hash in common and not both chain txids,
 * and not created in the same minutes (one import writes its legs within seconds; the listing has no import type, so
 * plan decides whether the imports differ).
 * The listing gives each action's first incoming and outgoing amount, its From and To, and its leg ids.
 */
export function actionsHeldTwiceAcrossImports(actions: ListedAction[]): string[] {
  const HOUR = 3_600_000;
  const raw = (v: unknown) => (/rawAddress:\s*([^|]*)/.exec(str(v as string))?.[1] ?? "").trim().toLowerCase();
  const amount = (v: unknown) => {
    const m = /^([\d.e+-]+) (\S+)/.exec(str(v as string));
    return m ? { quantity: Number(m[1]), currency: m[2].toLowerCase() } : null;
  };
  // The minutes the action's legs were created in, as one key: alike orders of one import share it
  const created = (a: ListedAction) =>
    [
      ...new Set(
        (String(a["Transaction IDs"] ?? "").match(/[0-9a-f]{24}/gi) ?? []).map((id) =>
          Math.floor(parseInt(id.slice(0, 8), 16) / 60),
        ),
      ),
    ]
      .sort()
      .join(",");
  type Entry = {
    id: string;
    key: string;
    time: number;
    quantity: number;
    tx: string;
    chain: boolean;
    created: string;
  };
  const byKey = new Map<string, Entry[]>();
  for (const a of actions) {
    const time = Date.parse(str(a.Date));
    // An action set to ignore (or spam) counts nothing, so it is no copy that counts
    if (Number.isNaN(time) || /^(ignore|spam)/i.test(str(a["Action Category"]))) continue;
    const tx = typeof a["Tx Hash"] === "string" ? normaliseTxid(a["Tx Hash"]) : "";
    for (const [side, account, value] of [
      ["in", raw(a.To), a.Incoming],
      ["out", raw(a.From), a.Outgoing],
    ] as const) {
      const v = amount(value);
      if (!v || !account) continue;
      const key = `${account}|${side}|${v.currency}`;
      const chain = typeof a["Tx Hash"] === "string" && chainTxid({ id: a["Tx Hash"] }) !== "";
      const entry = { id: a["Action ID"] as string, key, time, quantity: v.quantity, tx, chain, created: created(a) };
      byKey.set(key, [...(byKey.get(key) ?? []), entry]);
    }
  }
  const ids = new Set<string>();
  for (const same of byKey.values()) {
    same.sort((x, y) => x.time - y.time);
    for (let i = 0; i < same.length; i++) {
      for (let j = i + 1; j < same.length; j++) {
        const [x, y] = [same[i], same[j]];
        if (y.time - x.time > 2 * HOUR) break;
        if (x.id === y.id || (x.tx !== "" && x.tx === y.tx) || (x.chain && y.chain)) continue;
        if (Math.abs(x.quantity - y.quantity) > 0.25 * Math.max(x.quantity, y.quantity)) continue;
        if (x.created === "" || x.created === y.created) continue;
        ids.add(x.id).add(y.id);
      }
    }
  }
  return [...ids];
}

/** The txids of the run's rows plan matches to Summ's own imports: categorised rows, and protocol rows whose fee is
 * the gas of a request. */
export function categorisedTxids(rows: Row[], config: Config): Set<string> {
  const managed = new Set(config.managedChains);
  return new Set(rows.filter((r) => matchesOwnLegs(r, managed)).flatMap((r) => r.txids));
}

/** The ids of the listed actions whose tx hash is one of `txids`. */
export function actionsWithTxids(actions: ListedAction[], txids: Set<string>): string[] {
  return actions
    .filter((a) => typeof a["Tx Hash"] === "string" && txids.has(normaliseTxid(a["Tx Hash"])))
    .map((a) => a["Action ID"] as string);
}

const str = (v: string | string[] | undefined): string => (typeof v === "string" ? v : "");

/** A listed action as the snapshot keeps it. */
export function snapshotEntry(a: ListedAction): SnapshotEntry {
  return { id: a["Action ID"] as string, txHash: str(a["Tx Hash"]), category: str(a["Action Category"]), tags: a.tags };
}

/** The run's periods, with a day's margin each side for a leg dated near a boundary. */
export function rangeOf(files: Pick<RunFile, "period">[], timeZone: string): PullRange {
  const periods = periodsOf(files as RunFile[]);
  const from = periods.map((p) => p.from).sort()[0];
  const to = periods
    .map((p) => p.to)
    .sort()
    .at(-1) as string;
  return {
    from,
    to,
    after: startOfDay(from, timeZone) - DAY_MS,
    before: startOfDay(nextDay(to), timeZone) + DAY_MS,
  };
}

/** A filter limited to the range. */
function inRange(range: PullRange | null, rule?: Record<string, unknown>): Record<string, unknown> | undefined {
  if (!range) return rule;
  return {
    type: "and",
    rules: [...(rule ? [rule] : []), { type: "after", value: range.after }, { type: "before", value: range.before }],
  };
}

interface Header {
  startedAt: string;
  run: string | null;
  range: PullRange | null;
  managedSources: string[];
  managedChains: string[];
}

/** The time of the last write apply logged, or 0. */
function lastWrite(stateDir: string): number {
  const times = readLogLines<{ call?: string; time?: string }>(stateDir)
    .filter((l) => isWriteLine(l) && l.time)
    .map((l) => Date.parse(l.time as string));
  return times.length ? Math.max(...times) : 0;
}

/** The newest stopped pull of the same run, range and sources, and recent enough to resume. */
function resumable(
  stateDir: string,
  want: Omit<Header, "startedAt">,
  now: number,
): { name: string; header: Header } | null {
  const dir = join(stateDir, "snapshots");
  if (!existsSync(dir)) return null;
  const stopped = readdirSync(dir)
    .filter((f) => f.endsWith(".details.jsonl") && !existsSync(join(dir, f.replace(".details.jsonl", ".json"))))
    .sort()
    .reverse();
  for (const f of stopped) {
    const first = readFileSync(join(dir, f), "utf8").split("\n", 1)[0];
    let header: Header;
    try {
      header = JSON.parse(first);
    } catch {
      continue;
    }
    const { startedAt, ...same } = header;
    if (JSON.stringify(same) !== JSON.stringify(want) || now - Date.parse(startedAt) > RESUME_MS) continue;
    // A write since it started: apply would refuse this snapshot anyway
    if (lastWrite(stateDir) >= Date.parse(startedAt)) continue;
    return { name: f.replace(".details.jsonl", ""), header };
  }
  return null;
}

/** Summ's own setting for a loan's collateral. Only collateral's price rests on it, so a failed read is a warning and
 * plan leaves that price alone (spec: Collateral paid back). */
async function collateralSetting(client: Client): Promise<{ collateralAsNonTaxable?: boolean }> {
  try {
    return { collateralAsNonTaxable: parseCollateralAsNonTaxable(await client.callTool("get_tax_settings", {})) };
  } catch (e) {
    const why =
      e instanceof FormatChanged ? "its answer has changed, so summ-sync needs an update" : (e as Error).message;
    console.warn(
      `WARN: could not read Summ's tax setting for collateral (${why}). The pull goes on, but a plan from it does not use collateralWithdrawalCostBase "deposit-value"`,
    );
    return {};
  }
}

export async function pull(
  stateDir: string,
  runDir?: string,
  { all = false, client = new McpClient(stateDir) as Client, now = Date.now() } = {},
): Promise<string> {
  const config = loadConfig(stateDir);
  const run = runDir ? readRun(runDir, extraDirsOf(stateDir, config)) : null;
  // The range is the run's periods in summ-sync's timezone
  const timezoneNote = runDir ? checkRunTimezone(runDir, config.timezone) : null;
  if (timezoneNote) console.warn(`WARN: ${timezoneNote}`);
  const txids = run ? categorisedTxids(run.rows, config) : null;
  const range = run && !all ? rangeOf(run.files, config.timezone) : null;
  const want = {
    run: runDir ? resolve(runDir) : null,
    range,
    managedSources: config.managedSources,
    managedChains: config.managedChains,
  };
  const started = Date.now();
  const clock = () => new Date(now + Date.now() - started).toISOString();

  // A stopped pull goes on from what it read; otherwise a new one starts
  mkdirSync(join(stateDir, "snapshots"), { recursive: true });
  const earlier = resumable(stateDir, want, now);
  const startedAt = earlier?.header.startedAt ?? new Date(now).toISOString();
  const stamp = (time: string) => time.slice(0, 19).replace(/:/g, "-");
  // A pull started in the second another finished must not take over its file
  let name = earlier?.name ?? stamp(startedAt);
  for (let t = Date.parse(startedAt); !earlier && existsSync(join(stateDir, "snapshots", `${name}.details.jsonl`));)
    name = stamp(new Date((t += 1000)).toISOString());
  let details = detailsFile(join(stateDir, "snapshots", `${name}.json`));
  if (!earlier) appendFileSync(details, JSON.stringify({ startedAt, ...want }) + "\n");
  else if (!readFileSync(details, "utf8").endsWith("\n")) appendFileSync(details, "\n");
  const read = new Set(
    [...readDetails(details)].filter(([, d]) => now - Date.parse(d.at as string) <= FRESH_MS).map(([id]) => id),
  );
  if (earlier) console.log(`Resuming the pull of ${startedAt}: ${read.size} actions read so far`);
  console.log(range ? `Range: ${range.from} to ${range.to}, with a day's margin` : "Range: the whole history");
  await client.connect();

  let previous: string | null = null;
  for (let round = 1; round <= MAX_ROUNDS; round++) {
    console.log(`Round ${round}: listing every action (including ignored, spam and dust)`);
    const pages = await queryAll(client, inRange(range));
    const actions = pages.flatMap(parseActions);
    const total = parsePageHeader(pages[0]).total;
    const unique = new Set(actions.map((a) => a["Action ID"])).size;
    console.log(`  ${actions.length} actions parsed, ${unique} unique, server reported ${total}`);

    // An action Summ rebuilt while the list was paged appears under its new id only in the source query
    const listed = new Set(actions.map((a) => a["Action ID"]));
    const late: ListedAction[] = [];
    const needed = new Set<string>();
    for (const source of config.managedSources) {
      console.log(`  Source "${source}"`);
      const sourceActions = (await queryAll(client, inRange(range, { type: "source", value: [source] }))).flatMap(
        parseActions,
      );
      for (const a of sourceActions) {
        needed.add(a["Action ID"] as string);
        if (listed.has(a["Action ID"])) continue;
        listed.add(a["Action ID"]);
        late.push(a);
      }
    }
    if (txids) for (const id of actionsWithTxids(actions, txids)) needed.add(id);
    // Every leg on a token Summ's import got wrong is put right together, run or not: plan must see them all, and the
    // legs already put right (now on the right token), so verify sees them land and a later plan sees them right
    const currencyIds = [...MISIDENTIFIED_IDS, ...CORRECTED_IDS];
    for (const a of (
      await queryAll(
        client,
        inRange(range, {
          type: "or",
          rules: [
            { type: "txCurrency", value: currencyIds },
            { type: "feeCurrency", value: currencyIds },
          ],
        }),
      )
    ).flatMap(parseActions))
      if (listed.has(a["Action ID"])) needed.add(a["Action ID"] as string);
    // A tx a later import added again (spec: Copies a later import made): plan reads both copies to report it
    for (const id of actionsSharingTxAcrossImports([...actions, ...late])) if (listed.has(id)) needed.add(id);
    // An event two imports hold, under different tx hashes (spec: One event from two imports): plan reads both
    for (const id of actionsHeldTwiceAcrossImports([...actions, ...late])) if (listed.has(id)) needed.add(id);
    // A made-up leg an apply left in place can be outside all of those: plan must see whether it is still there
    // and so can a manual entry the config names, alone in its action
    for (const legId of [
      ...readLeftLegs(stateDir).map((l) => l.legId),
      ...config.deleteManualEntries.map((m) => m.legId),
      ...config.ignoreImportLegs.map((m) => m.legId),
    ]) {
      const text = await client.callTool("inspect_transaction", { transactionId: legId }).catch((e: Error) => {
        if (isLegAbsent(e.message, legId)) return null;
        throw e;
      });
      const id = text === null ? null : parseDetail(text).action._id;
      if (id !== null && listed.has(id)) needed.add(id);
    }

    const todo = [...needed].filter((id) => !read.has(id));
    console.log(`  ${needed.size} details needed, ${todo.length} to read`);
    let gone = 0;
    for (const [i, actionId] of todo.entries()) {
      let text: string;
      try {
        text = await client.callTool("inspect_transaction", { actionId });
      } catch (e) {
        // Rebuilt since it was listed: the next round lists its new id
        if (!/was not found/.test((e as Error).message)) throw e;
        gone++;
        continue;
      }
      appendFileSync(details, JSON.stringify({ a: actionId, at: clock(), ...parseDetail(text) }) + "\n");
      read.add(actionId);
      process.stdout.write(`\r  ${i + 1}/${todo.length}   `);
    }
    if (todo.length) process.stdout.write("\n");

    // Settled: nothing left to read, and the list is what the last round saw
    const seen = JSON.stringify([[...listed].sort(), [...needed].sort()]);
    const settled = todo.length === 0 && gone === 0 && seen === previous && unique === total && late.length === 0;
    previous = seen;
    if (!settled) continue;

    const stored = readDetails(details);
    // A leg in two actions: one was read before a rebuild moved the leg. Both are read again
    const owner = new Map<string, string>();
    const clash = new Set<string>();
    for (const id of needed) {
      for (const leg of legsOf(stored.get(id) as never)) {
        const other = owner.get(leg.legId);
        if (other && other !== id) for (const a of [other, id]) clash.add(a);
        owner.set(leg.legId, id);
      }
    }
    if (clash.size) {
      console.log(`  A leg is in two of ${[...clash].join(", ")}: reading them again`);
      for (const id of clash) read.delete(id);
      previous = null;
      continue;
    }
    const setting = await collateralSetting(client);
    // Named by its finish, so the latest snapshot is always the last one to finish
    const finished = clock();
    let file = join(stateDir, "snapshots", `${stamp(finished)}.json`);
    for (let t = Date.parse(finished); existsSync(file);)
      file = join(stateDir, "snapshots", `${stamp(new Date((t += 1000)).toISOString())}.json`);
    if (detailsFile(file) !== details) renameSync(details, detailsFile(file));
    details = detailsFile(file);
    writeSnapshot(file, {
      version: 2,
      takenAt: startedAt,
      finishedAt: finished,
      total,
      parsed: actions.length,
      unique,
      managedSources: config.managedSources,
      managedChains: config.managedChains,
      ...setting,
      run: want.run,
      range,
      rounds: round,
      details: needed.size,
      actions: actions.map((a) => ({
        ...snapshotEntry(a),
        ...(needed.has(a["Action ID"] as string) ? { detail: true as const } : {}),
      })),
    });
    console.log(`Snapshot written to ${file}`);
    // What changed in Summ since the last pull of this scope (spec: Changes on pull); the snapshot stands either way
    try {
      console.log(writeChanges(stateDir, file, actionsSharingTxAcrossImports([...actions, ...late])));
    } catch (e) {
      console.warn(`WARN: could not compare with the previous snapshot: ${(e as Error).message}`);
    }
    return file;
  }
  throw new Error(
    `Summ kept changing over ${MAX_ROUNDS} rounds (a recalculation or an import running?). No snapshot written; what was read is kept, and pull goes on from it.`,
  );
}
