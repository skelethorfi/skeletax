// The plan command: reads the run, the latest snapshot and the state tables, and writes
//
//   <state dir>/plans/<timestamp>/plan.json        the plan (input to apply)
//   <state dir>/plans/<timestamp>/plan.md          the same, for review
//   <state dir>/plans/<timestamp>/upload/<file>    per CSV file, the rows Summ lacks, for the user to upload
//
// <timestamp> is the second the plan was made in (UTC), with -2, -3 and so on for later plans in the same second.
//
// It writes nothing else: apply adds what the plan adopted and captured to adopted.csv and overrides.json.

import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { configSha, extraDirsOf, loadConfig } from "./config.ts";
import { decisionLines } from "./decisions.ts";
import {
  type Change,
  type DeleteEntry,
  type EditEntry,
  type LegValues,
  makePlan,
  parseScope,
  type Plan,
  type UploadedFile,
  type ValueMatch,
} from "./plan.ts";
import { checkRunTimezone, fileProtocol, parseCsvLine, readRun, readUnmapped, type Row, type RunFile } from "./run.ts";
import { latestSnapshot, type PullRange, readSnapshot, readSnapshotFile } from "./snapshot.ts";
import { type AppliedEdit, readAdopted, readApplyLog, readLeftLegs, readOverrides } from "./state.ts";

const show = (v: unknown) => (v === null || v === "" || v === undefined ? "–" : String(v));
const cell = (v: unknown) => show(v).replaceAll("|", "\\|");

/** A two-leg price edit, as one entry: what each leg gets. */
function matchLines(entries: EditEntry[]): string[] {
  const two = entries.filter((e) => e.match);
  if (!two.length) return [];
  return [
    "",
    "Sells whose quote Summ cannot price, each one entry in two edits: the sell, then the buy from the sell's value as Summ then shows it, so both sides hold the same value:",
    "",
    "| Row | Sell leg | Sell gets | Buy leg | Buy holds | Buy gets |",
    "| --- | --- | --- | --- | --- | --- |",
    ...two.map((e) => {
      const m = e.match as ValueMatch;
      const price = e.changes.find((c) => c.field === "price" && c.legId === m.baseLegId);
      return `| ${e.id} | \`${m.baseLegId}\` | ${price ? (price.local ? `${price.desired} (local)` : `US$${price.desired}`) : "keeps its price"} | \`${m.legId}\` | ${show(m.summ)} | ${m.desired === null ? "sell value / buy amount (local)" : `${m.desired} (local)`} |`;
    }),
  ];
}

/** Prices in the account's local currency, as Summ's is, so there is no rate to read. */
function localPriceLines(entries: EditEntry[], legs: Map<string, number>): string[] {
  return [
    "| Row | Leg | Value in Summ | Value after | Summ price | New price |",
    "| --- | --- | --- | --- | --- | --- |",
    ...entries.flatMap((e) =>
      e.changes
        .filter((c) => c.local)
        .map((c) => {
          // At the amount the leg has once the entry is applied, for the value after
          const held = legs.get(c.legId) ?? 0;
          const amount = Number(e.changes.find((o) => o.legId === c.legId && o.field === "quantity")?.desired ?? held);
          return `| ${e.id} | \`${c.legId}\` | ${(held * Number(c.summ ?? 0)).toFixed(2)} | ${(amount * Number(c.desired)).toFixed(2)} | ${show(c.summ)} | ${show(c.desired)} |`;
        }),
    ),
  ];
}

/** Where the price of collateral paid back comes from: its value is that of these deposits together. */
function depositLines(entries: EditEntry[]): string[] {
  return [
    "",
    "| Paid back | Deposit | Amount | Price in Summ | Value |",
    "| --- | --- | --- | --- | --- |",
    ...entries.flatMap((e) =>
      e.changes.flatMap((c) =>
        (c.deposits ?? []).map(
          (d) => `| ${e.id} | ${d.id} | ${d.amount} | ${d.price} | ${(d.amount * d.price).toFixed(2)} |`,
        ),
      ),
    ),
  ];
}

function changeLines(entries: EditEntry[]): string[] {
  return entries.flatMap((e) => [
    ...e.changes.map(
      (c: Change) => `| ${e.id} | ${c.leg} \`${c.legId}\` | ${c.field} | ${cell(c.summ)} | ${cell(c.desired)} |`,
    ),
    ...(e.ignore ?? []).map((legId) => `| ${e.id} | made-up leg \`${legId}\` | – | transfer | ignored |`),
  ]);
}

function section<T extends { filed: boolean }>(
  title: string,
  entries: T[],
  render: (entries: T[]) => string[],
): string[] {
  const out = [`## ${title} (${entries.length})`, ""];
  for (const [label, part] of [
    ["", entries.filter((e) => !e.filed)],
    [
      "### Amendments (filed years): apply only with --approve-filed\n\nA change here to an amount, price or type also moves the cost bases of later disposals of these assets, into later years and the current year, once Summ recalculates.",
      entries.filter((e) => e.filed),
    ],
  ] as const) {
    if (part.length === 0) continue;
    if (label) out.push(label, "");
    out.push(...render(part as T[]), "");
  }
  if (entries.length === 0) out.push("None.", "");
  return out;
}

/** One leg a delete removes or leaves, as the plan holds it. */
function legLine(e: DeleteEntry, what: string, l: LegValues): string {
  return `| ${show(e.id)} | ${cell(e.summId)} | ${cell(e.reason)} | ${what} | \`${l.legId}\` | ${l.side} | ${cell(l.trade)} | ${cell(l.currency)} | ${l.quantity} | ${l.feeQuantity === null ? "–" : `${l.feeQuantity} ${show(l.feeCurrency)}`} | ${l.timestamp} | ${cell(l.source)} | ${cell(l.importType)} | ${cell(l.comments.join("; "))} |`;
}

/** What becomes of a leg beside a delete: another entry may delete it. */
function fateOf(plan: Plan, l: LegValues): string {
  const other = plan.delete.find((d) => d.legIds.includes(l.legId));
  if (other) return `deleted by ${other.id ?? other.summId}`;
  if (l.importType === "soft-transfer") return "stays, ignored: Summ made it up";
  return l.importType === "assumed-fee" ? "stays; Summ-made, its id does not last" : "stays";
}

/** Where a file on an unmanaged chain goes: its rows have no tx of that chain (isOffChain), so not into its wallet,
 * but into the account of the protocol its name gives; a file without one (rows naming neither THORChain nor Maya as
 * From or To, e.g. hand-made, or a plan from before) into either. */
function uploadNote(plan: Plan, file: string): string {
  const chain = file.split("_")[2].toUpperCase();
  if (plan.managedChains.includes(chain)) return "";
  const protocol = fileProtocol(file);
  return protocol
    ? ` (into the ${protocol === "maya" ? "Maya" : "THORChain"} account, not the ${chain} wallet: no ${chain} tx of their own)`
    : ` (into the THORChain or Maya account, not the ${chain} wallet: no ${chain} tx of their own; its rows name neither as From or To: set the one they belong to, so the next plan puts them in that account's file)`;
}

export function renderPlan(
  plan: Plan,
  snapshot: string,
  run: string,
  legs: Map<string, number> = new Map(),
  rates: Map<string, number> = new Map(),
): string {
  const hasPrice = (e: EditEntry) => e.changes.some((c) => c.field === "price" && !c.local);
  const hasSetPrice = (e: EditEntry) => e.changes.some((c) => c.local && !c.deposits);
  const isPaidBack = (e: EditEntry) => e.changes.some((c) => c.deposits);
  const unpriced = (es: EditEntry[]) =>
    es
      .map((e) => ({ ...e, changes: e.changes.filter((c) => c.field !== "price") }))
      .filter((e) => e.changes.length || e.ignore?.length);
  const withoutPrices = unpriced(plan.edit);
  // An import's leg: categorised in the same edit, and listed with the prices
  const imports = (has: (e: EditEntry) => boolean) =>
    plan.categorise.filter(has).map((e) => ({ ...e, id: `${e.id} (Summ's import)` }));
  const withPrices = [...plan.edit.filter((e) => hasPrice(e) || (e.match && !hasSetPrice(e))), ...imports(hasPrice)];
  const withSetPrices = [...plan.edit.filter(hasSetPrice), ...imports(hasSetPrice)];
  const paidBack = [...plan.edit.filter(isPaidBack), ...imports(isPaidBack)];
  const lines = [
    "# Summ sync plan",
    "",
    `- Created: ${plan.createdAt}`,
    `- Snapshot: ${snapshot}`,
    `- Run: ${run}`,
    `- Periods: ${plan.periods.map((p) => `${p.from} to ${p.to}`).join(", ")} (${plan.timezone})`,
    `- Managed chains: ${plan.managedChains.join(", ")}; sources: ${plan.managedSources.join(", ") || "–"}; filed before: ${show(plan.filedBefore)}`,
    ...(plan.scope
      ? [
          `- Scope (plan --only): only the rows these entries match, and nothing else of the run: ${plan.scope.map((e) => `\`${e}\``).join(", ")}`,
          "- Counts of the run's rows, legs and matches cover the whole run; adoptions and the sections cover the scope",
        ]
      : []),
    "",
    "## Counts",
    "",
    ...Object.entries(plan.counts).map(([k, v]) => `- ${k}: ${v}`),
    ...plan.notes.map((n) => `- Note: ${n}`),
    "",
    ...decisionLines(plan.decisions ?? [], plan.checks ?? [], plan.decided ?? []),
    ...section(
      "Superseded extra rows (a run row is the same event; not uploaded, their legs adopt to it)",
      plan.superseded.map((e) => ({ ...e, filed: false })),
      (es) => ["| Extra row | Run row |", "| --- | --- |", ...es.map((e) => `| ${cell(e.extra)} | ${cell(e.run)} |`)],
    ),
    ...section("Delete (only with --approve-deletes)", plan.delete, (es) => [
      'Deletes are permanent. Apply compares each leg here with a fresh read, and stops on any difference, or on a made-up leg, a manual entry, or a leg the plan names elsewhere joining the action; any other leg that joined is split from and stays. A leg that stays is split from what is deleted, and Summ may then change its category. A delete marked "no txid" has none to look for, so the check for a manual entry naming it could not apply: only a manual entry in its action stops it.',
      "",

      "| Row | ID in Summ | Reason | What happens | Leg | Side | Type | Currency | Amount | Fee on the leg | Date | Source | Import type | Comments |",
      "| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |",
      ...es.flatMap((e) => [
        ...(e.legs ?? []).map((l) => legLine(e, e.txids?.length ? "deleted" : "deleted; no txid", l)),
        ...(e.others ?? []).map((l) => legLine(e, fateOf(plan, l), l)),
      ]),
    ]),
    ...section("Edit", withoutPrices, (es) => [
      "| Row | Leg | Field | Summ | Desired |",
      "| --- | --- | --- | --- | --- |",
      ...changeLines(es),
    ]),
    ...section("Edit: reference prices (Summ converts the USD price at its own rate)", withPrices, (es) => [
      ...priceLines(es, legs, rates),
      ...matchLines(es),
    ]),
    // Only when there is one: most plans have none
    ...(withSetPrices.length
      ? section("Edit: prices set in setPrices (in the Summ account's local currency)", withSetPrices, (es) => [
          ...localPriceLines(es, legs),
          ...matchLines(es),
        ])
      : []),
    ...(paidBack.length
      ? section(
          "Edit: collateral paid back, at its value when deposited (in the Summ account's local currency)",
          paidBack,
          (es) => [...localPriceLines(es, legs), ...depositLines(es)],
        )
      : []),
    ...section("Upload (files in upload/, uploaded by you)", plan.upload, (es) =>
      es.map((e) => `- ${e.file}: ${e.ids.length} rows${uploadNote(plan, e.file)}`),
    ),
    ...section("Categorise", unpriced(plan.categorise), (es) => [
      "| Row | Leg | Field | Summ | Desired |",
      "| --- | --- | --- | --- | --- |",
      ...changeLines(es),
    ]),
    ...section("Currency (Summ's import legs on a wrong token that no row takes)", plan.currency ?? [], (es) => [
      "| Leg | Field | Summ | Desired |",
      "| --- | --- | --- | --- |",
      ...es.flatMap((e) =>
        e.changes.map(
          (c) => `| ${show(c.legId)} | ${c.field} | ${show(String(c.summ))} | ${show(String(c.desired))} |`,
        ),
      ),
    ]),
    ...section("Ignore (Summ's import legs named in ignoreImportLegs)", plan.ignore ?? [], (es) => [
      "| Leg | Field | Summ | Desired |",
      "| --- | --- | --- | --- |",
      ...es.flatMap((e) =>
        e.changes.map(
          (c) => `| ${show(c.legId)} | ${c.field} | ${show(String(c.summ))} | ${show(String(c.desired))} |`,
        ),
      ),
    ]),
    ...section(
      "Held (nothing planned: held in summ-sync.json, the user's manual pairing, or a record the run could not map; a price edit awaiting a test)",
      plan.held,
      (es) => [
        "| Kind | Row | Reason | Left out |",
        "| --- | --- | --- | --- |",
        ...es.map(
          (e) =>
            `| ${e.kind} | ${show(e.id ?? e.summId)} | ${cell(e.reason)} | ${cell(e.held.join("; ") || "nothing to do")} |`,
        ),
      ],
    ),
    ...section("Report (for you to resolve)", plan.report, (es) => [
      "| Kind | Row | Legs | Detail |",
      "| --- | --- | --- | --- |",
      ...es.map((e) => `| ${e.kind} | ${show(e.id)} | ${(e.legIds ?? []).join(" ") || "–"} | ${cell(e.detail)} |`),
    ]),
    ...section(
      "Overridden (your values in Summ: kept unless retainUserEdit is no; undecided ones are listed until you decide)",
      plan.overridden.map((o) => ({ ...o, filed: false })),
      (es) => [
        "| Kind | Row | Leg | Field | Run | Yours | Run now |",
        "| --- | --- | --- | --- | --- | --- | --- |",
        ...es.map(
          (o) =>
            `| ${o.kind} | ${o.override.id} | ${o.override.leg} | ${o.override.field} | ${cell(o.override.run)} | ${cell(o.override.summ)} | ${cell(o.runNow)} |`,
        ),
      ],
    ),
  ];
  return lines.join("\n");
}

/** The rows of one upload file, each with its USD price, or null with none. */
function priceColumns(file: string): { id: string; price: number | null }[] {
  const [header, ...lines] = readFileSync(file, "utf8").split(/\r?\n/).filter(Boolean);
  const names = parseCsvLine(header);
  const [id, price, currency] = [
    "ID (Optional)",
    "Reference Price Per Unit (Optional)",
    "Reference Price Currency (Optional)",
  ].map((c) => names.indexOf(c));
  if (id < 0 || price < 0 || currency < 0) return [];
  return lines.map(parseCsvLine).map((values) => ({
    id: values[id],
    price: values[price] && values[currency] === "USD" ? Number(values[price]) : null,
  }));
}

/**
 * A new folder for a plan made at `time`, named by its second (`2024-01-02T03-04-05`), and claimed by creating it:
 * another plan in the same second gets `-2`, `-3` and so on, so neither overwrites the other.
 */
function planDir(stateDir: string, time: string): string {
  const stamp = join(stateDir, "plans", time.slice(0, 19).replace(/:/g, "-"));
  mkdirSync(join(stateDir, "plans"), { recursive: true });
  for (let n = 1; ; n++) {
    const dir = n === 1 ? stamp : `${stamp}-${n}`;
    try {
      mkdirSync(dir);
      return dir;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
    }
  }
}

/** Plan folders oldest first: by name, a same-second plan's number read as a number (`-10` after `-9`). */
const byPlanName = (a: string, b: string): number => a.localeCompare(b, "en", { numeric: true });

/** The USD price of each row in the newest upload file holding it: a plan's file is what the user uploaded. */
export function uploadedPrices(stateDir: string): Map<string, number> {
  const prices = new Map<string, number>();
  const plans = join(stateDir, "plans");
  if (!existsSync(plans)) return prices;
  for (const name of readdirSync(plans).sort(byPlanName)) {
    const dir = join(plans, name, "upload");
    if (!existsSync(dir)) continue;
    for (const file of readdirSync(dir).filter((f) => f.endsWith(".csv"))) {
      for (const { id, price } of priceColumns(join(dir, file))) {
        if (price !== null) prices.set(id, price);
        else prices.delete(id);
      }
    }
  }
  return prices;
}

/** Each row's price in every plan's upload file, oldest first. A plan is timed by its folder's name. */
export function uploadPriceFiles(stateDir: string): Map<string, UploadedFile[]> {
  const files = new Map<string, UploadedFile[]>();
  const plans = join(stateDir, "plans");
  if (!existsSync(plans)) return files;
  for (const name of readdirSync(plans).sort(byPlanName)) {
    const stamp = /^(\d{4}-\d\d-\d\dT\d\d)-(\d\d)-(\d\d)/.exec(name);
    const dir = join(plans, name, "upload");
    if (!stamp || !existsSync(dir)) continue;
    const planTime = Date.parse(`${stamp[1]}:${stamp[2]}:${stamp[3]}Z`);
    for (const file of readdirSync(dir).filter((f) => f.endsWith(".csv"))) {
      for (const { id, price } of priceColumns(join(dir, file))) {
        files.set(id, [...(files.get(id) ?? []), { planTime, price }]);
      }
    }
  }
  return files;
}

// An edit whose rate is this close to Summ's rate for its day or month most likely changes only the price's currency
const RATE_ONLY = 0.02;

const median = (values: number[]) => {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted.length % 2
    ? sorted[(sorted.length - 1) / 2]
    : (sorted[sorted.length / 2 - 1] + sorted[sorted.length / 2]) / 2;
};

/**
 * Summ's rate (local currency per USD) by the day (YYYY-MM-DD) and the month (YYYY-MM) of the row, in UTC: the median,
 * over the price edits the log confirms, of the local price Summ showed after the edit ÷ the USD price sent, each leg
 * once (its latest confirmed line). A line holding a local price gives none.
 */
export function summRates(log: AppliedEdit[]): Map<string, number> {
  const latest = new Map<string, { day: string; rate: number }>();
  for (const e of log) {
    const usd = Number(e.value);
    if (e.field !== "price" || e.local || e.after == null || !(usd > 0) || !(e.after > 0)) continue;
    const day = e.id?.match(/^(\d{4}-\d{2}-\d{2})T/)?.[1];
    if (day) latest.set(e.legId, { day, rate: e.after / usd });
  }
  const byKey = new Map<string, number[]>();
  for (const { day, rate } of latest.values())
    for (const key of [day, day.slice(0, 7)]) byKey.set(key, [...(byKey.get(key) ?? []), rate]);
  return new Map([...byKey].map(([key, rates]) => [key, median(rates)]));
}

/**
 * Price edits, largest first, those whose rate is furthest from Summ's rate for their day, or else month (summRates),
 * or with neither the list's median, at the head. An edit within RATE_ONLY of Summ's rate is counted as changing only
 * the currency.
 */
export function priceLines(
  entries: EditEntry[],
  legs: Map<string, number>,
  summ: Map<string, number> = new Map(),
): string[] {
  const rows = entries.flatMap((e) =>
    e.changes
      .filter((c) => c.field === "price")
      .map((c) => {
        // Summ has no price of its own (0 or none) for some rows, e.g. LP tokens: no rate to read
        const rate = c.summ ? Number(c.summ) / Number(c.desired) : null;
        const day = summ.get(e.id.slice(0, 10));
        const known = day ?? summ.get(e.id.slice(0, 7));
        const at = known === undefined ? null : { rate: known, of: day === undefined ? "month" : "day" };
        const off = rate !== null && at !== null ? rate / at.rate - 1 : null;
        return { e, c, rate, at, off, value: (legs.get(c.legId) ?? 0) * Number(c.summ ?? 0) };
      }),
  );
  if (!rows.length) return [];
  const listMedian = median(rows.flatMap((r) => (r.rate === null ? [] : [r.rate]))) || 0;
  // An edit with a Summ rate is read first: the list's median is a poor stand-in when the list spans years
  const distance = (r: (typeof rows)[number]) =>
    r.off !== null ? Math.abs(r.off) : Math.abs((r.rate as number) / listMedian - 1);
  const byDistance = (a: (typeof rows)[number], b: (typeof rows)[number]) =>
    Number(a.off === null) - Number(b.off === null) || distance(b) - distance(a);
  const line = (r: (typeof rows)[number]) =>
    `| ${r.e.id} | \`${r.c.legId}\` | ${r.value.toFixed(2)} | ${show(r.c.summ)} | ${show(r.c.desired)} | ${r.rate === null ? "–" : r.rate.toFixed(4)} | ${r.at === null ? "–" : `${r.at.rate.toFixed(4)} (${r.at.of})`} | ${r.off === null ? "–" : `${(r.off * 100).toFixed(1)}%`} |`;
  const table = [
    "| Row | Leg | Value in Summ | Summ price | USD price | Rate | Summ's rate | Off |",
    "| --- | --- | --- | --- | --- | --- | --- | --- |",
  ];
  const furthest = rows
    .filter((r) => r.rate !== null)
    .sort(byDistance)
    .slice(0, 10);
  const known = rows.filter((r) => r.off !== null);
  const priced = rows.filter((r) => r.rate !== null).length;
  const rateOnly = known.filter((r) => Math.abs(r.off as number) < RATE_ONLY).length;
  return [
    `Rate: Summ's price ÷ the USD price. Summ's rate: local currency per USD, the median, over the price edits applied before for rows of the same day, or else month, of the local price Summ showed after the edit ÷ the USD price sent. ${known.length} of the ${priced} edits Summ prices have one; ${rateOnly} of them are within ${RATE_ONLY * 100}% of it, so they most likely change only the price's currency, not its value. Every edit is made. Median rate of the list ${listMedian.toFixed(4)}.`,
    "",
    "Furthest from Summ's rate, then those with none, furthest from the list's median:",
    "",
    ...table,
    ...furthest.map(line),
    "",
    "All, largest value first:",
    "",
    ...table,
    ...[...rows].sort((a, b) => b.value - a.value).map(line),
  ];
}

/** Upload files: per CSV file (and filed or not), its header and the rows Summ lacks, in the file's order. */
export function uploadFiles(plan: Plan, files: RunFile[], rows: Row[]): { name: string; text: string }[] {
  const byId = new Map(rows.map((r) => [r.id, r]));
  return plan.upload.map((u) => {
    // An upload file of one protocol is named after its rows' file, which gives the header
    const header = (files.find((f) => f.name === (byId.get(u.ids[0]) as Row).file) as RunFile).header;
    const name = u.filed ? u.file.replace(/\.csv$/, "_filed.csv") : u.file;
    return { name, text: [header, ...u.ids.map((id) => (byId.get(id) as Row).line)].join("\n") + "\n" };
  });
}

/** `only`: a scope file (plan --only), one entry per line (parseScope). `acceptIncomplete`: plan from a snapshot
 * whose list held fewer or more unique actions than Summ reported (plan --accept-incomplete). */
export function writePlan(
  stateDir: string,
  runDir: string,
  only?: string,
  { acceptIncomplete = false }: { acceptIncomplete?: boolean } = {},
): string {
  const config = loadConfig(stateDir);
  const scope = only === undefined ? undefined : parseScope(readFileSync(only, "utf8"));
  if (scope && scope.length === 0) throw new Error(`${only}: no scope entries`);
  const snapshotDir = latestSnapshot(stateDir);
  const snapshot = readSnapshot(snapshotDir);
  const { files, rows } = readRun(runDir, extraDirsOf(stateDir, config));
  const timezoneNote = checkRunTimezone(runDir, config.timezone);
  const pulled = readSnapshotFile(snapshotDir);
  // pull writes no such snapshot; one from elsewhere, or a parse that lost actions, would plan on part of Summ
  if (typeof pulled.unique === "number" && pulled.unique !== pulled.total && !acceptIncomplete)
    throw new Error(
      `The latest snapshot lists ${pulled.unique} unique actions of the ${pulled.total} Summ reported: pull again, or plan with --accept-incomplete to plan on it anyway`,
    );
  if (pulled.version === 2 && pulled.run !== resolve(runDir))
    throw new Error(`The latest snapshot was pulled for ${pulled.run ?? "no run"}, not ${resolve(runDir)}: pull again`);
  if (
    pulled.version === 2 &&
    JSON.stringify([pulled.managedSources, pulled.managedChains]) !==
      JSON.stringify([config.managedSources, config.managedChains])
  )
    throw new Error("managedSources or managedChains changed since the latest snapshot: pull again");
  const now = new Date().toISOString();
  const { plan, rows: planned } = makePlan({
    files,
    rows,
    legs: snapshot.legs,
    history: snapshot.history,
    txHashes: snapshot.txHashes,
    config,
    adopted: readAdopted(stateDir),
    overrides: readOverrides(stateDir),
    applyLog: readApplyLog(stateDir),
    leftLegs: readLeftLegs(stateDir),
    uploadedPrices: uploadedPrices(stateDir),
    uploadFiles: uploadPriceFiles(stateDir),
    now,
    scope,
    unmapped: readUnmapped(runDir),
    collateralAsNonTaxable: pulled.collateralAsNonTaxable,
  });

  // A leg dated outside the range is not in the snapshot, so a row could look missing, or a tx's other copy go unseen.
  // Only an edit of a leg the plan can see, in a current year, rests on nothing it cannot see: an import's leg too,
  // when only its price changes and no made-up leg is to be ignored
  if (pulled.range) {
    const categorising = plan.categorise.filter(
      (e) => e.filed || e.ignore?.length || e.changes.some((c) => c.field !== "price"),
    );
    const wider = [
      plan.upload.length ? `${plan.upload.reduce((n, u) => n + u.ids.length, 0)} uploads` : "",
      plan.delete.length ? `${plan.delete.length} deletes` : "",
      categorising.length ? `${categorising.length} categorisations` : "",
      plan.edit.some((e) => e.filed) ? `edits in filed years` : "",
      plan.currency?.length ? `${plan.currency.length} currency corrections` : "",
    ].filter(Boolean);
    if (wider.length)
      throw new Error(
        `This plan has ${wider.join(", ")}, but the snapshot covers only ${(pulled.range as PullRange).from} to ${(pulled.range as PullRange).to}, and these rest on legs outside it. Pull with --all and plan again.`,
      );
    plan.notes.unshift(
      `The snapshot covers only ${(pulled.range as PullRange).from} to ${(pulled.range as PullRange).to}: reports can miss or misstate a tx with legs outside it`,
    );
  }

  if (timezoneNote) plan.notes.unshift(timezoneNote);

  const dir = planDir(stateDir, now);
  mkdirSync(join(dir, "upload"));
  writeFileSync(
    join(dir, "plan.json"),
    JSON.stringify(
      {
        snapshot: snapshot.name,
        run: resolve(runDir),
        configSha: configSha(stateDir),
        ...(only ? { scopeFile: resolve(only) } : {}),
        ...plan,
      },
      null,
      2,
    ) + "\n",
  );
  writeFileSync(
    join(dir, "plan.md"),
    renderPlan(
      plan,
      snapshot.name,
      resolve(runDir),
      new Map(snapshot.legs.map((l) => [l.legId, l.quantity])),
      summRates(readApplyLog(stateDir)),
    ) + "\n",
  );
  for (const file of uploadFiles(plan, files, planned)) writeFileSync(join(dir, "upload", file.name), file.text);

  console.log(
    Object.entries(plan.counts)
      .map(([k, v]) => `${k}: ${v}`)
      .join(", "),
  );
  if (plan.decisions?.length) console.log(`${plan.decisions.length} decisions to read first: see plan.md`);
  console.log(`Plan written to ${dir}`);
  return dir;
}
