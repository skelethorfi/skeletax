// plan: the differences between a run (the desired state) and a snapshot of Summ. Pure: it reads nothing and
// calls nothing; the CLI (writePlan) reads the inputs and writes the plan. Spec: docs/specs/summ-sync.md.

import type { Config, Hold } from "./config.ts";
import { type Decided, type Decision, decisionsOf, type PlanCheck } from "./decisions.ts";
import { before, inPeriod } from "./dates.ts";
import {
  parseCsvLine,
  periodsOf,
  protocolFileName,
  rowProtocol,
  type Row,
  type RunFile,
  type Unmapped,
} from "./run.ts";
import { type Leg, normaliseTxid } from "./snapshot.ts";
import type { AppliedEdit, LegRole, Override, Value, LeftLeg } from "./state.ts";
import { type SummType, summBlockchain, summType } from "./summ-types.ts";

/** A row's price in one plan's upload file: null when the file has it with no USD price. */
export interface UploadedFile {
  planTime: number;
  price: number | null;
}

/**
 * The price every plan file made before the leg existed gives it: any of them can be the one uploaded, so files that
 * disagree (a price added in a later plan) give none, and the leg is edited once to the same USD price at worst.
 */
export function priceUploadedBefore(files: UploadedFile[] | undefined, createdAt: string): number | null {
  const created = Date.parse(createdAt);
  const before = files?.filter((f) => f.planTime < created) ?? [];
  return before.length && before.every((f) => f.price === before[0].price) ? before[0].price : null;
}

export interface PlanInput {
  files: RunFile[];
  rows: Row[];
  legs: Leg[];
  history: Map<string, string[]>;
  txHashes: Set<string>;
  config: Config;
  adopted: Map<string, string>;
  overrides: Override[];
  applyLog: AppliedEdit[];
  /** Made-up legs an apply left in place (readLeftLegs). */
  leftLegs?: LeftLeg[];
  /** The USD price of each row in the newest upload file holding it (plans/<time>/upload). */
  uploadedPrices?: Map<string, number>;
  /** Each plan's upload-file price of a row, oldest first: says what a leg was uploaded with (spec: Prices). */
  uploadFiles?: Map<string, UploadedFile[]>;
  now: string;
  /** plan --only: the scope's entries (scopeMatch); the plan covers only the rows they match. */
  scope?: string[];
  /** The records the run could not map (readUnmapped); null for a run made before unmapped.json. */
  unmapped?: Unmapped[] | null;
  /** Summ's own setting for a loan's collateral; absent when the snapshot does not hold it. */
  collateralAsNonTaxable?: boolean;
}

export interface Change {
  leg: LegRole;
  legId: string;
  field: string;
  summ: Value;
  desired: Value;
  /** A price in the Summ account's local currency (setPrices, or `deposits`); without it, a price is in USD. */
  local?: true;
  /** What the price of collateral paid back comes from (collateralWithdrawalCostBase): its deposits, at Summ's prices. */
  deposits?: CollateralDeposit[];
}

/** A deposit of a loan's collateral: the row's amount, and the local price its leg holds in Summ. */
export interface CollateralDeposit {
  id: string;
  amount: number;
  price: number;
}

/**
 * The second edit of a one-row sell whose quote Summ cannot price: once the base leg holds its price, this leg takes
 * the local price that gives it the base leg's value (spec: Prices).
 */
export interface ValueMatch {
  legId: string;
  baseLegId: string;
  summ: Value;
  /** The local price, when the base leg is not edited first; null when only the base's edit will tell. */
  desired: number | null;
}

/** Edits of one row's legs (managed) or of Summ's own leg (categorised). */
export interface EditEntry {
  id: string;
  filed: boolean;
  actionId: string;
  changes: Change[];
  match?: ValueMatch;
  /**
   * Categorised only: the other side Summ made up to pair its leg as a transfer (importType soft-transfer), to
   * be ignored once the leg is categorised and Summ has split it off into an action of its own.
   */
  ignore?: string[];
  /** The row's txids: a manual entry naming one at apply stops the entry. A plan made before these has none. */
  txids?: string[];
}

/** A leg as the pull read it: what a delete shows in plan.md, and compares with a fresh read at apply. */
export interface LegValues {
  legId: string;
  side: string;
  id: string;
  trade: string;
  currency: string;
  quantity: number;
  timestamp: string;
  source: string;
  importType: string;
  from: string;
  to: string;
  blockchain: string;
  description: string;
  price: number | null;
  /** The fee Summ keeps on the leg itself: it goes with the leg. */
  feeQuantity: number | null;
  feeCurrency: string | null;
  comments: string[];
}

export const legValues = (l: Leg): LegValues => ({
  legId: l.legId,
  side: l.side,
  id: l.id,
  trade: l.trade,
  currency: l.currency,
  quantity: l.quantity,
  timestamp: l.timestamp,
  source: l.source,
  importType: l.importType,
  from: l.from,
  to: l.to,
  blockchain: l.blockchain,
  description: l.description,
  price: l.price ?? null,
  feeQuantity: l.feeQuantity ?? null,
  feeCurrency: l.feeCurrency ?? null,
  comments: l.comments,
});

/** The txids a manual entry names: in its description or comments, or as its Tx Hash. */
export const txidsNamedBy = (l: Leg): string[] => [
  ...new Set([
    ...[...[l.description, ...l.comments].join(" ").matchAll(/[0-9a-fA-F]{64}/g)].map((m) => m[0].toLowerCase()),
    ...(/^[0-9a-f]{64}$/.test(normaliseTxid(l.id)) ? [normaliseTxid(l.id)] : []),
  ]),
];

export interface DeleteEntry {
  /** The row the legs belong to, or null when the run has no row for them. */
  id: string | null;
  /** The ID the legs carry in Summ. */
  summId: string;
  filed: boolean;
  legIds: string[];
  actionIds: string[];
  reason: string;
  /** Legs of other rows or sources in the same actions (deleting by action would remove them too). */
  otherLegs: number;
  /** The values of `legIds`, compared at apply. A plan made before these has none, and its deletes are refused. */
  legs?: LegValues[];
  /** The other legs by name, compared at apply; a leg not among them that joined is split away from, unless the plan names it elsewhere. */
  others?: LegValues[];
  /** The row's txids, or with no row those its legs name: a manual entry naming one at apply stops the entry. */
  txids?: string[];
  /** Named in the config's deleteManualEntries: these legs are manual entries, excused from what holds or stops the others. */
  manual?: boolean;
}

export interface UploadEntry {
  file: string;
  filed: boolean;
  ids: string[];
}

export interface ReportEntry {
  kind:
    | "no-leg"
    | "several-legs"
    | "duplicate-leg"
    | "leg-claimed-twice"
    | "not-in-snapshot"
    | "fee"
    | "ambiguous-adoption"
    | "legacy-lookalike"
    | "extra-overlap"
    | "manual-entry"
    | "other-source"
    | "foreign-pair"
    | "price-blank"
    | "made-up-left"
    | "import-copy"
    | "exchange-copy";
  filed: boolean;
  id?: string;
  legIds?: string[];
  /** The row's txids: the action's first, then, on an L1 payout or the L1 side of a symmetric add, the one Summ's import lists. */
  txids?: string[];
  detail: string;
}

/** A row nothing is planned for: held by the config, or in an event whose Summ actions hold a manual entry. Kind
 * `price`: only the row's price edit is left out. Kind `unmapped`: legs with no row in the run, of a record the run
 * could not map. */
export interface HeldEntry {
  kind: "hold" | "manual-pairing" | "price" | "unmapped";
  filed: boolean;
  /** The row, or null for legs with no row in the run (then summId names them). */
  id: string | null;
  summId?: string;
  /** For manual-pairing: the manual legs; for a hold or an unmapped record with no row: the held legs. */
  legIds?: string[];
  reason: string;
  /** What the plan would have done, left out. */
  held: string[];
}

export interface OverriddenEntry {
  kind: "captured" | "undecided" | "run-changed" | "gone";
  override: Override;
  /** For run-changed: the run's value now. */
  runNow?: Value;
}

export interface Plan {
  createdAt: string;
  managedChains: string[];
  managedSources: string[];
  filedBefore: string | null;
  timezone: string;
  periods: { from: string; to: string }[];
  /** plan --only: the scope's entries; absent for the whole run. */
  scope?: string[];
  counts: Record<string, number>;
  adopted: { legId: string; id: string }[];
  /** Extra rows left out because a run row is the same event: Summ's legs of the extra row adopt to the run row. */
  superseded: { extra: string; run: string }[];
  delete: DeleteEntry[];
  edit: EditEntry[];
  upload: UploadEntry[];
  categorise: EditEntry[];
  /** Legs of Summ's imports the config names in ignoreImportLegs: their type set to ignored. Absent from older plans. */
  ignore?: EditEntry[];
  /** Legs of Summ's imports on a wrong token that no row takes: their currency put right. Absent from older plans. */
  currency?: EditEntry[];
  report: ReportEntry[];
  held: HeldEntry[];
  overridden: OverriddenEntry[];
  notes: string[];
  /** What the deletes leave behind, with the options: reported, and changing nothing in the plan. */
  decisions?: Decision[];
  checks?: PlanCheck[];
  /** What summ-sync.json has already closed, with its reason. */
  decided?: Decided[];
}

export interface PlanResult {
  plan: Plan;
  /** adopted.csv after this plan: the input's plus the legs adopted now. */
  adopted: Map<string, string>;
  /** overrides.json after this plan: the input's plus the ones captured now. */
  overrides: Override[];
  /** The run's rows as planned, for upload files: a protocol row on an L1 file without its fee. */
  rows: Row[];
}

const SOFT_TRANSFER = "soft-transfer";
const IGNORED = new Set(["ignoreIn", "ignoreOut"]);

/** How far apart, in seconds, an old leg and its row may be when adopted by wallet instead of the exact second. */
export const ADOPT_WINDOW = 120;
/** How much later, in seconds, an old export put a UTC time in the hour the local clock skips for daylight saving. */
export const DAYLIGHT_SAVING_SLIP = 3600;
/** How far apart, in seconds, an unadopted old leg and a row with its currency, amount and wallet are reported. */
export const LOOKALIKE_WINDOW = 86400;

const STABLE_ID = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z\.[a-z-]+\.[0-9a-f]{12}$/;

// A price helper: the spam row older exports gave beside each LP token row, to read its value from. It counts nothing.
const HELPER_ID = /\.price-helper\.[0-9a-f]{12}$/;
const isPriceHelper = (id: string, legs: Leg[]) =>
  legs.every(
    (l) =>
      l.trade === "spamIn" &&
      (HELPER_ID.test(id) || l.description.includes("Dummy transaction to get market price to then manually apply")),
  );

/** A description without its place in the action ("2/3 - "): that moves when the exporter adds or drops a row. */
const unnumbered = (description: string) => description.trim().replace(/^\d+\/\d+ - /, "");

// Change-history labels of the fields the plan edits (inspect_transaction, "## Change History")
const HISTORY_LABELS: Record<string, string> = {
  trade: "Category",
  quantity: "Quantity",
  timestamp: "Date",
  from: "From",
  to: "To",
  blockchain: "Blockchain",
};

/**
 * Whether a line of the change history is an edit of the field by `who`. One edit that changes the field on several legs
 * (a merge) names each leg: "Category on Cross Chain Buy: Cross Chain Buy → Buy, Category on Cross Chain Sell: ..."
 */
function isEditOf(line: string, who: string, label: string): boolean {
  return new RegExp(`(?:^|, )${label}(?: on [^:→]+)?: `).test(line.split(` · ${who} · `)[1] ?? "");
}

/**
 * A difference below 1e-8 of the amount, or of one unit at the 8th decimal, is equal: the exporter's amounts
 * carry THORChain's 8 decimals, while Summ's own imports hold an L1 amount (e.g. ETH gas) in full.
 */
export function sameAmount(a: number, b: number): boolean {
  return Math.abs(a - b) <= Math.max(1e-8 * Math.max(Math.abs(a), Math.abs(b)), 1.000001e-8);
}

const seconds = (time: string) => Math.floor(Date.parse(time) / 1000);

export function same(field: string, a: Value, b: Value): boolean {
  if (a === null || b === null || a === "" || b === "") return (a ?? "") === (b ?? "");
  if (field === "quantity") return sameAmount(Number(a), Number(b));
  if (field === "timestamp") return seconds(String(a)) === seconds(String(b));
  if (field === "trade") return a === b;
  return String(a).toLowerCase() === String(b).toLowerCase();
}

export const sameCurrency = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
/** Currencies Summ's imports give the wrong token: by Summ's id, the run's currency and the id of its token. Summ's
 * Terra import has Terra Classic's stablecoin as TerraUSD (Wormhole) (spec: Categorised rows). */
const MISIDENTIFIED: Record<string, { currency: string; id: string; chain: string }> = {
  "terrausd-wormhole": { currency: "USTC", id: "terrausd", chain: "terra" },
};
/** Summ's ids of the wrong tokens: pull reads every action that holds one. */
export const MISIDENTIFIED_IDS = Object.keys(MISIDENTIFIED);
/** The ids they are put right to: pull reads those actions too, so a leg already put right stays in view (verify sees
 * it land, and a later plan sees it is right). */
export const CORRECTED_IDS = [...new Set(Object.values(MISIDENTIFIED).map((wrong) => wrong.id))];
/** The run's currency a leg of Summ's import holds once its currency is put right: its own when Summ has it right. */
// Only the import that gets it wrong: the token itself, held on its own chain, is right as it is
const misidentified = (leg: Leg) => {
  const wrong = leg.currencyId ? MISIDENTIFIED[leg.currencyId] : undefined;
  return wrong && sameCurrency(leg.blockchain, wrong.chain) ? wrong : undefined;
};
const holdsCurrency = (leg: Leg, currency: string) =>
  sameCurrency(misidentified(leg)?.currency ?? leg.currency, currency);
/** The wallet of the leg's side: the sender of an outgoing leg, the receiver of an incoming one. */
const sameWallet = (leg: Leg, row: Row) =>
  leg.side === "outgoing" ? sameCurrency(leg.from, row.from) : sameCurrency(leg.to, row.to);
/** When Summ created a leg: its createdAt, else the time its id holds (a database id starts with its creation time). */
export function createdOf(leg: Leg): string {
  if (leg.createdAt) return new Date(leg.createdAt).toISOString();
  return /^[0-9a-f]{24}$/i.test(leg.legId) ? new Date(parseInt(leg.legId.slice(0, 8), 16) * 1000).toISOString() : "";
}
const DAY_MS = 24 * 60 * 60 * 1000;
/** Two legs of one tx alike enough to be one leg imported twice: side, quantity and account. Currency, From and To
 * are left out: they are what a user's edit of the first changes. */
const sameCopy = (a: Leg, b: Leg) =>
  a.side === b.side &&
  sameAmount(a.quantity, b.quantity) &&
  sameCurrency(a.source, b.source) &&
  normaliseTxid(a.id) === normaliseTxid(b.id);
/**
 * Legs a later import added again (spec: Copies a later import made): each import leg, not ignored, that repeats an
 * earlier import leg of the same tx, side, quantity and account, created more than a day after it. Grouped by the
 * copy's action, with the earlier legs they repeat.
 */
export function importCopies(legs: Leg[], managedSources: Set<string>): { copies: Leg[]; originals: Leg[] }[] {
  const imported = legs.filter(
    (l) =>
      !managedSources.has(l.source) &&
      !["manual", "assumed-fee", SOFT_TRANSFER].includes(l.importType) &&
      !IGNORED.has(l.trade) &&
      normaliseTxid(l.id) !== "" &&
      createdOf(l) !== "",
  );
  const byTx = new Map<string, Leg[]>();
  for (const l of imported) byTx.set(normaliseTxid(l.id), [...(byTx.get(normaliseTxid(l.id)) ?? []), l]);
  const groups = new Map<string, { copies: Leg[]; originals: Leg[] }>();
  for (const same of byTx.values()) {
    for (const copy of same) {
      const earlier = same.filter(
        (o) =>
          o.legId !== copy.legId &&
          sameCopy(o, copy) &&
          Date.parse(createdOf(copy)) - Date.parse(createdOf(o)) > DAY_MS,
      );
      if (!earlier.length) continue;
      const g = groups.get(copy.actionId) ?? { copies: [], originals: [] };
      g.copies.push(copy);
      for (const o of earlier) if (!g.originals.includes(o)) g.originals.push(o);
      groups.set(copy.actionId, g);
    }
  }
  return [...groups.values()];
}
const HOUR_MS = 60 * 60 * 1000;
/** A leg's tx hash when it is a chain's (64 hex digits, or a long base58 signature), not an exchange's own id. */
export const chainTxid = (l: Pick<Leg, "id">) => {
  const tx = normaliseTxid(l.id);
  return /^[0-9a-f]{64}$/.test(tx) || /^[1-9A-HJ-NP-Za-km-z]{64,90}$/.test(l.id) ? tx : "";
};
/** The account of a leg's side: the receiver of an incoming leg, the sender of an outgoing one. */
const accountOf = (l: Leg) => (l.side === "incoming" ? l.to : l.from).toLowerCase();
/** The fees of a leg's currency in its action: its fee legs, and a fee Summ holds on the leg itself. */
export function feesBeside(legs: Leg[], l: Leg): number[] {
  const own =
    Number(l.feeQuantity) > 0 && sameCurrency(l.feeCurrency ?? l.currency, l.currency) ? [Number(l.feeQuantity)] : [];
  const fees = legs.filter(
    (f) =>
      f.actionId === l.actionId && f.side === "fees" && !IGNORED.has(f.trade) && sameCurrency(f.currency, l.currency),
  );
  return [...own, ...fees.map((f) => f.quantity)];
}
/**
 * Pairs of legs one account holds twice from two imports (spec: One event from two imports): in different actions,
 * same account, side and currency, within two hours, with no tx hash in common (a shared one is an import copy), the
 * quantities equal or apart by exactly a fee of the same currency in one of the two actions (a fee leg or one held
 * on the leg; an exchange's withdrawal amount may include its fee), and from different imports (import types differ, or created more than an
 * hour apart: one import adds its legs together, so two real orders alike from one import are not paired). Grouped
 * by the pair of actions.
 */
export function exchangeCopies(legs: Leg[], managedSources: Set<string>): { a: Leg[]; b: Leg[] }[] {
  const imported = legs.filter(
    (l) =>
      l.side !== "fees" &&
      !managedSources.has(l.source) &&
      // A wallet's import is a chain's record, which a copy repeats under the same tx hash (an import copy)
      !["manual", "assumed-fee", SOFT_TRANSFER, "wallet"].includes(l.importType) &&
      !IGNORED.has(l.trade) &&
      accountOf(l) !== "" &&
      createdOf(l) !== "",
  );
  const apartByFee = (big: Leg, small: Leg) =>
    [...feesBeside(legs, big), ...feesBeside(legs, small)].some((fee) =>
      sameAmount(big.quantity, small.quantity + fee),
    );
  const byKey = new Map<string, Leg[]>();
  for (const l of imported) {
    const key = `${accountOf(l)}|${l.side}|${l.currency.toLowerCase()}`;
    byKey.set(key, [...(byKey.get(key) ?? []), l]);
  }
  // Every pair that fits, then each leg with its nearest in time only (two alike legs on both sides pair one to one)
  const fits: { x: Leg; y: Leg; gap: number }[] = [];
  for (const same of byKey.values()) {
    same.sort((x, y) => Date.parse(x.timestamp) - Date.parse(y.timestamp));
    for (let i = 0; i < same.length; i++) {
      for (let j = i + 1; j < same.length; j++) {
        const [x, y] = [same[i], same[j]];
        const gap = Date.parse(y.timestamp) - Date.parse(x.timestamp);
        if (gap > 2 * HOUR_MS) break;
        if (x.actionId === y.actionId) continue;
        // One chain tx on both is an import copy (equal) or two events (different); an exchange's own id or none may
        // be one event
        const [tx, ty] = [chainTxid(x), chainTxid(y)];
        if ((tx && ty) || (normaliseTxid(x.id) !== "" && normaliseTxid(x.id) === normaliseTxid(y.id))) continue;
        const amounts =
          sameAmount(x.quantity, y.quantity) || (x.quantity > y.quantity ? apartByFee(x, y) : apartByFee(y, x));
        const imports =
          x.importType !== y.importType || Math.abs(Date.parse(createdOf(x)) - Date.parse(createdOf(y))) > HOUR_MS;
        if (amounts && imports) fits.push({ x, y, gap });
      }
    }
  }
  const paired = new Set<string>();
  const groups = new Map<string, { a: Leg[]; b: Leg[] }>();
  for (const { x, y } of fits.sort((p, q) => p.gap - q.gap)) {
    if (paired.has(x.legId) || paired.has(y.legId)) continue;
    paired.add(x.legId).add(y.legId);
    // The earlier-created side first, so a pair reads the same whichever leg was found first
    const [first, second] = createdOf(x) <= createdOf(y) ? [x, y] : [y, x];
    const key = `${first.actionId}|${second.actionId}`;
    const g = groups.get(key) ?? { a: [], b: [] };
    g.a.push(first);
    g.b.push(second);
    groups.set(key, g);
  }
  return [...groups.values()];
}

/** Legs of one tx where the user split a part off and ignored it: exactly one not ignored, and together the row's
 * amount (or its amount plus its fee). */
function isHandSplit(legs: Leg[], amount: number, gross: number): boolean {
  const total = legs.reduce((sum, l) => sum + l.quantity, 0);
  return (
    legs.length > 1 &&
    legs.filter((l) => !IGNORED.has(l.trade)).length === 1 &&
    (sameAmount(total, amount) || sameAmount(total, gross))
  );
}

const hasFee = (row: Row) => row.feeAmount !== "" && Number(row.feeAmount) !== 0;

/** Types whose amount never moves on an L1 chain: LP and savers tokens, older runs' price helpers, and what a refund kept (on an
 * L1 file the exporter writes `fee` and `lost` only for that). No import of the L1 holds them, so on an L1 file they
 * are managed (uploaded into the THORChain or Maya account). THORChain and Maya hold these types on chain, so a
 * user who leaves those chains to Summ's import leaves these rows to it too. */
export const PROTOCOL_TYPES = new Set(["receive-lp-token", "return-lp-token", "spam", "fee", "lost"]);
/** Roles (in the row's ID) of rows whose amount did not move either, though their types do elsewhere: the collateral
 * of a loan ended by its TCY claim. The same list as the exporter's UPLOAD_ROLES. */
export const PROTOCOL_ROLES = new Set(["loan-end-collateral", "loan-end-repayment", "loan-end-trade"]);
const roleOf = (id: string) => id.match(/\.([a-z-]+)\.[0-9a-f]{12}$/)?.[1] ?? "";
const NATIVE_CHAINS = new Set(["THOR", "MAYA"]);

/** A row no import of an L1 chain holds: it has no tx of that chain of its own. */
export const isOffChain = (row: Pick<Row, "type" | "id">) =>
  PROTOCOL_TYPES.has(row.type) || PROTOCOL_ROLES.has(roleOf(row.id));

export const isProtocolRow = (row: Row, managedChains: Set<string>) =>
  !managedChains.has(row.chain) && !NATIVE_CHAINS.has(row.chain) && isOffChain(row);

/** A row the user uploads: on a managed chain, or one no import of its L1 chain can hold. */
export const isManaged = (row: Row, managedChains: Set<string>) =>
  managedChains.has(row.chain) || isProtocolRow(row, managedChains);

const FEE_COLUMNS = ["Fee Currency (Optional)", "Fee Amount (Optional)"];
const csvField = (value: string) => (/[",]/.test(value) ? `"${value.replaceAll('"', '""')}"` : value);

/** A protocol row's fee is the L1 gas of its request (a withdraw sent from the L1 wallet): Summ's import of that
 * wallet holds the tx and its gas, so the row is matched and uploaded without it, or the gas would count twice.
 * `columns` are the indices of the fee columns in the row's file. */
function withoutFee(row: Row, columns: number[]): Row {
  const values = parseCsvLine(row.line);
  for (const i of columns) if (i >= 0) values[i] = "";
  return { ...row, feeCurrency: "", feeAmount: "", line: values.map(csvField).join(",") };
}

/** Rows plan matches to Summ's own imports: categorised rows, and protocol rows whose fee is the gas of a request
 * Summ's import holds. */
export const matchesOwnLegs = (row: Row, managedChains: Set<string>) =>
  !isManaged(row, managedChains) || (isProtocolRow(row, managedChains) && hasFee(row));

/** Two values are one when they differ only by a float's noise: Summ holds an uploaded sell's sides this close. */
export const sameValue = (a: number, b: number) => Math.abs(a - b) <= 1e-9 * Math.max(Math.abs(a), Math.abs(b));

/** The types of a swap's rows: what an import's leg may take a price from (spec: Prices). */
const SWAP_TYPES = new Set(["bridge-trade-in", "bridge-trade-out"]);

/** The amount a sell's value goes by: Summ holds one paying its fee in the asset sold with the fee in its quantity, and
 * values what it bought at the amount net of that fee. */
export function soldAmount(base: Leg, legs: Leg[]): number {
  if (base.side !== "outgoing") return base.quantity;
  const fees = legs.filter((l) => l.side === "fees" && l.id === base.id && sameCurrency(l.currency, base.currency));
  return fees.reduce((left, l) => left - l.quantity, base.quantity);
}

const hasQuote = (row: Row, type: SummType) => type.quote !== undefined && row.quoteCurrency !== "";
const typeOf = (row: Row) => summType(row.type) as SummType;
export const txidsOf = (legs: Leg[]) =>
  legs.flatMap((l) => [...l.description.matchAll(/[0-9a-fA-F]{64}/g)].map((m) => m[0].toLowerCase()));

/** The row's base, quote and fee legs among `legs`, or why the legs do not have the row's shape. */
function shapeOf(row: Row, legs: Leg[]): { base: Leg; quote?: Leg; fee?: Leg } | string {
  const type = typeOf(row);
  const nonFee = legs.filter((l) => l.side !== "fees");
  const fees = legs.filter((l) => l.side === "fees");
  const base = nonFee.filter((l) => l.side === type.side);
  const quote = nonFee.filter((l) => l.side !== type.side);
  const wantQuote = hasQuote(row, type) ? 1 : 0;
  const wantFee = hasFee(row) ? 1 : 0;
  if (base.length !== 1 || quote.length !== wantQuote || fees.length !== wantFee) {
    return `shape: Summ has ${base.length} ${type.side}, ${quote.length} opposite and ${fees.length} fee legs; the row needs 1, ${wantQuote} and ${wantFee}`;
  }
  return { base: base[0], quote: quote[0], fee: fees[0] };
}

/**
 * Extra rows (hand-made files) that a run row now exports itself: the same txids, type, currency, amount, second
 * and wallet (the sender of an outgoing row, the receiver of an incoming one). They are left out, so Summ's legs of the extra row become legacy legs and adopt to the run row. An
 * extra row that shares a txid with run rows moving the same currency on the same side, and fits none of them in
 * the rest, is an overlap (unless its ID is in `keep`): it may be one of them in an older shape.
 */
export function supersede(
  rows: Row[],
  keep: string[] = [],
): { rows: Row[]; superseded: { extra: Row; run: Row }[]; overlaps: { extra: Row; run: Row[] }[] } {
  const own = rows.filter((r) => !r.extra);
  const superseded: { extra: Row; run: Row }[] = [];
  const overlaps: { extra: Row; run: Row[] }[] = [];
  const side = (row: Row) => summType(row.type)?.side;
  for (const extra of rows.filter((r) => r.extra && r.txids.length)) {
    const sharing = own.filter((r) => r.txids.some((t) => extra.txids.includes(t)));
    const same = sharing.filter(
      (r) =>
        extra.txids.every((t) => r.txids.includes(t)) &&
        r.type === extra.type &&
        sameCurrency(r.baseCurrency, extra.baseCurrency) &&
        sameAmount(Number(r.baseAmount), Number(extra.baseAmount)) &&
        seconds(r.timestamp) === seconds(extra.timestamp) &&
        // The wallet of the row's side; the other side is a label that changed between exports
        (side(r) === "outgoing" ? sameCurrency(r.from, extra.from) : sameCurrency(r.to, extra.to)),
    );
    const alike = sharing.filter((r) => side(r) === side(extra) && sameCurrency(r.baseCurrency, extra.baseCurrency));
    if (same.length === 1) superseded.push({ extra, run: same[0] });
    else if (alike.length && !keep.includes(extra.id)) overlaps.push({ extra, run: alike });
  }
  const left = new Set(superseded.map((s) => s.extra));
  return { rows: rows.filter((r) => !left.has(r)), superseded, overlaps };
}

export function makePlan(input: PlanInput): PlanResult {
  const { config, now } = input;
  const managedChains = new Set(config.managedChains);
  const feeColumns = new Map(
    input.files.map((f) => [f.name, FEE_COLUMNS.map((c) => parseCsvLine(f.header).indexOf(c))]),
  );
  const requestGas = input.rows.filter((r) => isProtocolRow(r, managedChains) && hasFee(r));
  const { rows, superseded, overlaps } = supersede(
    input.rows.map((r) => (requestGas.includes(r) ? withoutFee(r, feeColumns.get(r.file) ?? []) : r)),
    config.keepExtra,
  );
  const unmapped = [...new Set(rows.map((r) => r.type).filter((t) => !summType(t)))];
  if (unmapped.length) throw new Error(`No Summ type for CSV type ${unmapped.join(", ")}: add it to src/summ-types.ts`);

  const managedSources = new Set(config.managedSources);
  const periods = periodsOf(input.files);
  const inScope = (time: string) => periods.some((p) => inPeriod(time, p, config.timezone));
  const isFiled = (time: string) => config.filedBefore !== null && before(time, config.filedBefore, config.timezone);

  const adopted = new Map(input.adopted);
  // An override of a superseded extra row is kept for the run row that took its place
  const supersededBy = new Map(superseded.map((s) => [s.extra.id, s.run.id]));
  let overrides = input.overrides.map((o) =>
    supersededBy.has(o.id) ? { ...o, id: supersededBy.get(o.id) as string } : o,
  );
  const plan: Plan = {
    createdAt: now,
    managedChains: config.managedChains,
    managedSources: config.managedSources,
    filedBefore: config.filedBefore,
    timezone: config.timezone,
    periods,
    ...(input.scope ? { scope: input.scope } : {}),
    counts: {},
    adopted: [],
    superseded: [],
    delete: [],
    edit: [],
    upload: [],
    categorise: [],
    report: [],
    held: [],
    overridden: [],
    notes: [],
  };
  const legsByAction = new Map<string, Leg[]>();
  for (const leg of input.legs) legsByAction.set(leg.actionId, [...(legsByAction.get(leg.actionId) ?? []), leg]);
  const unmappedChains = new Set<string>();
  const priceHeld: HeldEntry[] = [];
  const setPrices = new Map(config.setPrices.map((s) => [s.id, s.price]));
  // The rows whose set price was compared with a leg's
  const setPriceSeen = new Set<string>();
  // The price of each row of collateral paid back, or why it has none (collateralWithdrawalCostBase); filled once every
  // row has its leg
  const collateral = new Map<string, { price: number; deposits: CollateralDeposit[] } | string>();
  // The rows of collateral paid back that have a leg to price
  const collateralSeen = new Set<string>();
  const lastPriceLine = (legId: string) =>
    input.applyLog.filter((e) => e.field === "price" && e.legId === legId).at(-1);

  // Drift and overrides: a change the plan would make is kept as the user's when an override says so, or
  // when the action's history shows the user changed that field and apply-log has no such edit. An override
  // records the user's decision on the value they set (retainUserEdit): yes keeps it; undecided keeps it and
  // lists it on every plan; no plans the run's value. A value other than the one decided on is a new edit.
  function resolve(id: string, actionId: string, change: Change): Change | null {
    const found = overrides.find((o) => o.id === id && o.leg === change.leg && o.field === change.field);
    const decidedAgainst = found?.retainUserEdit === "no";
    const override = decidedAgainst ? undefined : found;
    if (decidedAgainst && same(change.field, change.summ, found.summ)) return change;
    const desired = override ? override.summ : change.desired;
    if (override && !same(change.field, override.run, change.desired)) {
      plan.overridden.push({ kind: "run-changed", override, runNow: change.desired });
    }
    if (same(change.field, change.summ, desired)) {
      if (override?.retainUserEdit === "undecided") plan.overridden.push({ kind: "undecided", override });
      return null;
    }
    const label = HISTORY_LABELS[change.field];
    const userEdited = (input.history.get(actionId) ?? []).some((h) => isEditOf(h, "user", label));
    const ours = input.applyLog.some(
      (e) => e.legId === change.legId && e.field === change.field && same(change.field, e.value, change.summ),
    );
    if (label && userEdited && !ours) {
      const captured: Override = {
        id,
        leg: change.leg,
        field: change.field,
        run: change.desired,
        summ: change.summ,
        seenAt: now,
        reason: "",
        retainUserEdit: "undecided",
      };
      overrides = [...overrides.filter((o) => o !== found), captured];
      plan.overridden.push({ kind: "captured", override: captured });
      return null;
    }
    return { ...change, desired };
  }

  // Prices: Summ keeps no USD figure, so the USD price a leg holds comes from the sync's own records: the local
  // price Summ showed after the sync's edit says whether that edit still stands (spec: Prices).
  // A set price is the user's decision, in the currency Summ shows, so it is compared with the leg itself and goes
  // before the run's price and any override. `usd`: false for a row whose own reference price Summ is not given
  // The price of collateral paid back takes the place of the run's, so a price the user edited goes before it
  function priceChange(row: Row, base: Leg, usd = true): Change | "holds" | null {
    const set = setPrices.get(row.id);
    if (set !== undefined) {
      setPriceSeen.add(row.id);
      return sameValue(base.price ?? 0, set)
        ? "holds"
        : { leg: "base", legId: base.legId, field: "price", summ: base.price ?? null, desired: set, local: true };
    }
    const summ = base.price ?? null;
    const found = overrides.find((o) => o.id === row.id && o.leg === "base" && o.field === "price");
    const decided = found && same("price", found.summ, summ);
    const paidBack = collateral.get(row.id);
    if (paidBack) collateralSeen.add(row.id);
    // Its deposits give no price yet: Summ's stays, and a note says why
    if (typeof paidBack === "string") {
      if (decided && found.retainUserEdit === "undecided") plan.overridden.push({ kind: "undecided", override: found });
      return null;
    }
    const history = input.history.get(base.actionId) ?? [];
    const count = (who: string) => history.filter((h) => isEditOf(h, who, "Price")).length;
    const users = count("user");
    const own = lastPriceLine(base.legId);
    // A set price is in the currency Summ shows, so it can be told by its own value when no result was logged
    const stands =
      own?.after != null
        ? same("price", own.after, summ)
        : own?.local === true && sameValue(summ ?? 0, Number(own.value));
    // A decision on this very price says the price is not the sync's, whatever the mark says
    // A set price's line holds no USD price
    const recorded =
      own && stands
        ? own.local
          ? null
          : Number(own.value)
        : !own && !decided && users === 0
          ? base.createdAt && managedSources.has(base.source)
            ? priceUploadedBefore(input.uploadFiles?.get(row.id), base.createdAt)
            : base.priceValueCurrency === "USD"
              ? (input.uploadedPrices?.get(row.id) ?? null)
              : null
          : null;
    // Not the sync's price: its edit no longer stands, a price other than the one decided on, or more edits in the
    // action's history than the sync's own edits of its legs. A read-back that failed (after null) says no more than
    // that, so the edit is made again
    const actionLegs = new Set((legsByAction.get(base.actionId) ?? [base]).map((l) => l.legId));
    const lines = input.applyLog.filter((e) => e.intent && e.field === "price" && actionLegs.has(e.legId)).length;
    const foreign =
      !stands && (own?.after != null || (found !== undefined && !decided) || users - count("undo") > lines);

    const usdPrice =
      usd && row.referencePrice && row.referencePriceCurrency === "USD" ? Number(row.referencePrice) : null;
    const desired = paidBack?.price ?? usdPrice;
    if (desired === null) {
      // Any set price of the leg's, as the last one may never have reached Summ
      const setBefore = input.applyLog.find(
        (e) => e.local && e.field === "price" && e.legId === base.legId && sameValue(summ ?? 0, Number(e.value)),
      );
      if (own?.local && setBefore)
        plan.report.push({
          kind: "price-blank",
          filed: isFiled(row.timestamp),
          id: row.id,
          legIds: [base.legId],
          detail: `Summ still holds ${setBefore.value} (local currency), a price setPrices or collateralWithdrawalCostBase gave before; there is no price of the run's to put in its place, and an edit cannot give the price back to Summ`,
        });
      else if (recorded !== null)
        plan.report.push({
          kind: "price-blank",
          filed: isFiled(row.timestamp),
          id: row.id,
          legIds: [base.legId],
          detail: `the row has no reference price now; Summ holds US$${recorded} from an earlier one, and an edit cannot give the price back to Summ`,
        });
      return null;
    }
    if (decided && found.retainUserEdit !== "no") {
      if (!same("price", found.run, desired))
        plan.overridden.push({ kind: "run-changed", override: found, runNow: desired });
      if (found.retainUserEdit === "undecided") plan.overridden.push({ kind: "undecided", override: found });
      return null;
    }
    if (paidBack && sameValue(summ ?? 0, paidBack.price)) return "holds";
    if (foreign && !decided) {
      const captured: Override = {
        id: row.id,
        leg: "base",
        field: "price",
        run: desired,
        summ,
        seenAt: now,
        reason: "",
        retainUserEdit: "undecided",
      };
      overrides = [...overrides.filter((o) => o !== found), captured];
      plan.overridden.push({ kind: "captured", override: captured });
      return null;
    }
    if (paidBack)
      return {
        leg: "base",
        legId: base.legId,
        field: "price",
        summ,
        desired,
        local: true,
        deposits: paidBack.deposits,
      };
    return recorded === desired ? "holds" : { leg: "base", legId: base.legId, field: "price", summ, desired };
  }

  // A price edit must not part a one-row sell's proceeds from its cost base. Decided per quote: Summ cannot price it
  // (source unknown): the quote leg follows the base leg's value. It has a market price: the price edit is held
  function tradePrice(
    row: Row,
    base: Leg,
    quote: Leg,
    price: Change | "holds" | null,
    amounts: [number, number],
  ): { price: Change | null; match?: ValueMatch } {
    if (price === null) return { price: null };
    const change = price === "holds" ? null : price;
    if (quote.currencySource !== "unknown") {
      const parted = !sameValue((base.price ?? 0) * amounts[0], (quote.price ?? 0) * amounts[1]);
      if (change || parted)
        priceHeld.push({
          kind: "price",
          filed: isFiled(row.timestamp),
          id: row.id,
          legIds: [base.legId, quote.legId],
          reason: `Summ has a market price for ${quote.currency}: awaiting a test of what upload produces`,
          held: [
            change
              ? `price of the base leg ${change.summ} -> ${change.local ? `${change.desired} (local)` : `US$${change.desired}`}`
              : "the base leg holds its price, and the quote leg a value other than the base leg's",
          ],
        });
      return { price: null };
    }
    const match = valueMatch(row, base, quote, change, amounts);
    return { price: change, ...(match ? { match } : {}) };
  }

  // The quote leg's price is compared by value, not with a recorded figure, so a row repaired by hand plans nothing. A
  // price that parts the sides and is not the sync's is the user's: kept, as for a base leg
  function valueMatch(
    row: Row,
    base: Leg,
    quote: Leg,
    change: Change | null,
    [baseAmount, quoteAmount]: [number, number],
  ): ValueMatch | null {
    if (!(quoteAmount > 0)) return null;
    const summ = quote.price ?? null;
    const value = (base.price ?? 0) * baseAmount;
    const equal = sameValue(value, (summ ?? 0) * quoteAmount);
    const found = overrides.find((o) => o.id === row.id && o.leg === "quote" && o.field === "price");
    const decided = found && same("price", found.summ, summ);
    if (decided && found.retainUserEdit !== "no") {
      if (found.retainUserEdit === "undecided") plan.overridden.push({ kind: "undecided", override: found });
      return null;
    }
    if (!change && (equal || !(value > 0))) return null;
    const desired = change ? null : value / quoteAmount;
    if (!equal && !decided) {
      const history = input.history.get(quote.actionId) ?? [];
      const count = (who: string) => history.filter((h) => isEditOf(h, who, "Price")).length;
      const actionLegs = new Set((legsByAction.get(quote.actionId) ?? [quote]).map((l) => l.legId));
      const lines = input.applyLog.filter((e) => e.intent && e.field === "price" && actionLegs.has(e.legId)).length;
      const own = lastPriceLine(quote.legId);
      const stands = own?.after != null && same("price", own.after, summ);
      if (!stands && (own?.after != null || found !== undefined || count("user") - count("undo") > lines)) {
        const captured: Override = {
          id: row.id,
          leg: "quote",
          field: "price",
          run: desired,
          summ,
          seenAt: now,
          reason: "",
          retainUserEdit: "undecided",
        };
        overrides = [...overrides.filter((o) => o !== found), captured];
        plan.overridden.push({ kind: "captured", override: captured });
        return null;
      }
    }
    return { legId: quote.legId, baseLegId: base.legId, summ, desired };
  }

  function compare(leg: Leg, role: LegRole, field: keyof Leg, desired: Value): Change[] {
    const summ = leg[field] as Value;
    return same(field, summ, desired) ? [] : [{ leg: role, legId: leg.legId, field, summ, desired }];
  }

  // ---- Managed rows: matched by ID (or through adopted.csv), compared, else uploaded
  plan.superseded = superseded.map((s) => ({ extra: s.extra.id, run: s.run.id }));
  // An extra row that overlaps run rows without being the same event: none of them is uploaded
  const overlapHeld = new Set<string>();
  for (const { extra, run } of overlaps) {
    for (const r of [extra, ...run]) overlapHeld.add(r.id);
    plan.report.push({
      kind: "extra-overlap",
      filed: isFiled(extra.timestamp),
      id: extra.id,
      txids: extra.txids,
      detail: `the extra row shares a txid and currency with ${run.map((r) => r.id).join(", ")} but differs in type, amount, time or wallet; if it is the same event, move its file out of extraDirs, else add its ID to keepExtra; none of these rows is uploaded`,
    });
  }

  const managedRows = rows.filter((r) => isManaged(r, managedChains));
  const rowsById = new Map(managedRows.map((r) => [r.id, r]));
  const groups = new Map<string, Leg[]>();
  for (const leg of input.legs.filter((l) => managedSources.has(l.source))) {
    const id = adopted.get(leg.legId) ?? leg.id;
    groups.set(id, [...(groups.get(id) ?? []), leg]);
  }
  const matched = new Map<string, Leg[]>();
  const legacy: [string, Leg[]][] = [];
  let outOfScope = 0;
  // A run without price helpers leaves those of older exports in Summ alone: they count nothing. A run that has them
  // (an older exporter's) matches them as any other row. One kept in an extra folder says nothing about the run.
  const runHasHelpers = rows.some((r) => !r.extra && HELPER_ID.test(r.id));
  let helpersLeft = 0;
  const deleteGroup = (summId: string, legs: Leg[], row: Row | null, reason: string) => {
    const actionIds = [...new Set(legs.map((l) => l.actionId))];
    const legIds = legs.map((l) => l.legId);
    const others = actionIds.flatMap((a) => legsByAction.get(a) ?? []).filter((l) => !legIds.includes(l.legId));
    plan.delete.push({
      id: row?.id ?? null,
      summId,
      filed: row ? isFiled(row.timestamp) : legs.some((l) => isFiled(l.timestamp)),
      legIds,
      actionIds,
      reason,
      otherLegs: others.length,
      legs: legs.map(legValues),
      others: others.map(legValues),
      txids: (row ? row.txids : txidsOf(legs)).filter((t) => !/^0+$/.test(t)),
    });
  };
  for (const [id, legs] of groups) {
    if (rowsById.has(id)) matched.set(id, legs);
    else if (!legs.some((l) => inScope(l.timestamp))) outOfScope += legs.length;
    else if (!runHasHelpers && isPriceHelper(id, legs)) helpersLeft += legs.length;
    else if (STABLE_ID.test(id)) deleteGroup(id, legs, null, "no row in the run");
    else legacy.push([id, legs]);
  }

  // Adoption of legs uploaded with an old <file>:<n> ID: the one unmatched row with the same currency and amount
  // and, when the leg's description has txids, the same txids. Best first: the same type at the same second;
  // the same type within ADOPT_WINDOW in the same wallet (old exports took some times from another source);
  // another type on the same side at the same second in the same wallet, then within the window (an old type,
  // edited to the row's); the same type exactly DAYLIGHT_SAVING_SLIP after the row in the same wallet.
  // Each rank is settled before the next, so a looser fit never blocks or takes a row an exact fit claims. At one
  // rank, a row several old legs claim goes to the one not ignored, when exactly one is not and it fits no other
  // row there (rows held back at a closer rank aside): the others are its ignored duplicates, deleted, and take no
  // further part in adoption or the lookalike check.
  const unmatchedRows = managedRows.filter((r) => !matched.has(r.id));
  const fits = new Map<string, { row: Row; rank: number }[]>();
  for (const [summId, legs] of legacy) {
    const txids = txidsOf(legs);
    fits.set(
      summId,
      unmatchedRows.flatMap((row) => {
        const type = typeOf(row);
        const base = legs.filter((l) => l.side === type.side);
        if (base.length !== 1) return [];
        const leg = base[0];
        if (
          !sameCurrency(leg.currency, row.baseCurrency) ||
          !sameAmount(leg.quantity, Number(row.baseAmount)) ||
          !txids.every((t) => row.txids.includes(t))
        )
          return [];
        const apart = Math.abs(seconds(leg.timestamp) - seconds(row.timestamp));
        const sameType = leg.trade === type.trade;
        if (sameType && apart === 0) return [{ row, rank: 0 }];
        if (!sameWallet(leg, row)) return [];
        if (sameType && seconds(leg.timestamp) - seconds(row.timestamp) === DAYLIGHT_SAVING_SLIP)
          return [{ row, rank: 4 }];
        if (apart > ADOPT_WINDOW) return [];
        return [{ row, rank: sameType ? 1 : apart === 0 ? 2 : 3 }];
      }),
    );
  }
  const heldBack = new Set<string>();
  let pending = legacy;
  const ignoredGroup = new Map(legacy.map(([summId, legs]) => [summId, legs.every((l) => IGNORED.has(l.trade))]));
  // An ignored twin that yielded a row to its kept leg takes no further part: it is that leg's duplicate, deleted
  const yielded = new Map<string, string[]>();
  for (const rank of [0, 1, 2, 3, 4]) {
    const atRank = (summId: string) =>
      (fits.get(summId) ?? []).filter((f) => f.rank === rank && !matched.has(f.row.id)).map((f) => f.row);
    // A row held back for an ambiguous leg is never taken by a looser fit
    const found = new Map(pending.map(([summId]) => [summId, atRank(summId).filter((r) => !heldBack.has(r.id))]));
    const claimants = new Map<string, string[]>();
    for (const [summId, rows] of found)
      for (const row of rows) claimants.set(row.id, [...(claimants.get(row.id) ?? []), summId]);
    for (const ids of claimants.values()) {
      const kept = ids.filter((id) => !ignoredGroup.get(id));
      // Only when the kept leg takes the row: it fits no other row at this rank
      if (ids.length < 2 || kept.length !== 1 || (found.get(kept[0]) as Row[]).length !== 1) continue;
      for (const id of ids.filter((x) => ignoredGroup.get(x))) yielded.set(id, [...(yielded.get(id) ?? []), kept[0]]);
    }
    for (const id of yielded.keys()) found.set(id, []);
    for (const [rowId, ids] of claimants)
      claimants.set(
        rowId,
        ids.filter((id) => !yielded.has(id)),
      );
    const claims = new Map([...claimants].map(([rowId, ids]) => [rowId, ids.length]));
    const settled = new Set<string>();
    for (const [summId, legs] of pending) {
      if (yielded.has(summId)) continue;
      const rows = found.get(summId) as Row[];
      const blocked = atRank(summId).filter((r) => heldBack.has(r.id) && !rows.includes(r));
      if (rows.length === 0 && blocked.length === 0) continue;
      settled.add(summId);
      if (rows.length === 1 && claims.get(rows[0].id) === 1) {
        for (const leg of legs) {
          adopted.set(leg.legId, rows[0].id);
          plan.adopted.push({ legId: leg.legId, id: rows[0].id });
        }
        matched.set(rows[0].id, legs);
        continue;
      }
      // Every row the leg fits at any rank is held back, so none of them is uploaded beside it
      const all = [...new Set((fits.get(summId) ?? []).map((f) => f.row).filter((r) => !matched.has(r.id)))];
      for (const row of all) heldBack.add(row.id);
      const fitted = [...rows, ...blocked];
      plan.report.push({
        kind: "ambiguous-adoption",
        filed: isFiled(legs[0].timestamp),
        legIds: legs.map((l) => l.legId),
        detail: `old ID ${summId} fits ${fitted.length} rows (${fitted.map((r) => r.id).join(", ")})${rows.length <= 1 ? ", which other old IDs fit too" : ""}; these rows are not uploaded${
          all.length > fitted.length
            ? ` (nor ${all
                .filter((r) => !fitted.includes(r))
                .map((r) => r.id)
                .join(", ")}, which it fits less well)`
            : ""
        }`,
      });
    }
    pending = pending.filter(([summId]) => !settled.has(summId) && !yielded.has(summId));
  }
  for (const [summId, legs] of legacy) {
    if (yielded.has(summId))
      deleteGroup(
        summId,
        legs,
        null,
        `old ID: an ignored duplicate of old ID ${(yielded.get(summId) as string[]).join(", ")}`,
      );
  }
  // An old leg no row was adopted to, while an unmatched row has its currency and amount in the same wallet within
  // LOOKALIKE_WINDOW (and its txids, if the leg names any), may be that row with another time or type: uploading
  // the row and deleting the leg could double a disposal or lose the leg's pairing, so both are reported instead.
  // A price helper (spam) counts nothing, so it doubles nothing: never a lookalike
  for (const [summId, legs] of pending) {
    const txids = txidsOf(legs);
    const lookalikes = unmatchedRows.filter(
      (row) =>
        row.type !== "spam" &&
        !matched.has(row.id) &&
        txids.every((t) => row.txids.includes(t)) &&
        legs.some(
          (l) =>
            l.side === typeOf(row).side &&
            sameCurrency(l.currency, row.baseCurrency) &&
            sameAmount(l.quantity, Number(row.baseAmount)) &&
            sameWallet(l, row) &&
            Math.abs(seconds(l.timestamp) - seconds(row.timestamp)) <= LOOKALIKE_WINDOW,
        ),
    );
    if (lookalikes.length === 0) {
      deleteGroup(
        summId,
        legs,
        null,
        "old ID: no row in the run with its txid, currency and amount at its time, or near it in its wallet",
      );
      continue;
    }
    for (const row of lookalikes) heldBack.add(row.id);
    plan.report.push({
      kind: "legacy-lookalike",
      filed: isFiled(legs[0].timestamp),
      legIds: legs.map((l) => l.legId),
      detail: `old ID ${summId} was adopted to no row, but ${lookalikes.map((r) => r.id).join(", ")} ${lookalikes.length === 1 ? "has" : "have"} its currency and amount in the same wallet within a day; neither deleted nor uploaded`,
    });
  }

  // A row whose ID is on legs of a source not in managedSources was uploaded under another account:
  // uploading it again would duplicate it
  const otherSources = new Map<string, Leg[]>();
  for (const leg of input.legs) {
    if (!managedSources.has(leg.source) && rowsById.has(leg.id))
      otherSources.set(leg.id, [...(otherSources.get(leg.id) ?? []), leg]);
  }

  const toUpload: Row[] = [];
  // Collateral paid back whose price waits for its deposits' legs, some of which are Summ's own
  const isPaidBack = (row: Row) =>
    config.collateralWithdrawalCostBase === "deposit-value" &&
    row.type === "collateral-withdrawal" &&
    !setPrices.has(row.id);
  // Why no collateral paid back is priced at its deposits: with Summ's own setting on, the deposit is no sale at that
  // value, so it is not the cost of what comes back
  const collateralLeft =
    input.collateralAsNonTaxable === false
      ? null
      : input.collateralAsNonTaxable
        ? "Summ's own tax setting treats collateral as non-taxable, so its deposit is no sale at the value of that day"
        : "the snapshot does not hold Summ's own tax setting for collateral, which decides whether a deposit is a sale: pull again";
  const pricedLater: [Row, Leg][] = [];
  /** The currencies a remade row changes: a leg's name in Summ, and the row's. */
  const renames: { id: string; from: string; to: string }[] = [];
  for (const row of managedRows) {
    const legs = matched.get(row.id);
    if (!legs) {
      const elsewhere = otherSources.get(row.id);
      if (elsewhere) {
        const sources = [...new Set(elsewhere.map((l) => l.source))].join(", ");
        plan.report.push({
          kind: "other-source",
          filed: isFiled(row.timestamp),
          id: row.id,
          legIds: elsewhere.map((l) => l.legId),
          detail: `the row is in Summ under ${sources}, not in managedSources; add the source to summ-sync.json`,
        });
      } else if (!heldBack.has(row.id) && !overlapHeld.has(row.id)) toUpload.push(row);
      continue;
    }
    const isAdopted = legs.some((l) => adopted.has(l.legId));
    // A row with no fee whose legs in Summ have one (old exports put an own-wallet transfer's fee on both
    // sides) loses only that fee leg: deleted alone, the rest compared as usual
    const lostFees = hasFee(row) ? [] : legs.filter((l) => l.side === "fees");
    const shape = shapeOf(
      row,
      legs.filter((l) => !lostFees.includes(l)),
    );
    const remake = (reason: string) => {
      deleteGroup(legs[0].id, legs, row, reason);
      toUpload.push(row);
    };
    if (typeof shape === "string") {
      remake(shape);
      continue;
    }
    // Summ split a leg of the row into another action (e.g. after a time edit of one leg): one edit cannot
    // reach both, and an upload puts the row back together
    if (new Set(legs.map((l) => l.actionId)).size > 1) {
      remake("legs in several actions");
      continue;
    }
    const { base, quote, fee } = shape;
    // An edit cannot set a description, an ID or a currency the MCP does not know (LP tokens), so a row
    // that changed in one of them is deleted and uploaded again. An adopted leg keeps its old wording.
    const renamed = [
      { from: base.currency, to: row.baseCurrency },
      ...(quote ? [{ from: quote.currency, to: row.quoteCurrency }] : []),
      ...(fee ? [{ from: fee.currency, to: row.feeCurrency }] : []),
    ].filter((c) => !sameCurrency(c.from, c.to));
    if (renamed.length) {
      renames.push(...renamed.map((c) => ({ id: row.id, ...c })));
      remake("currency changed");
      continue;
    }
    if (!isAdopted && unnumbered(base.description) !== unnumbered(row.description)) {
      remake("description changed");
      continue;
    }
    if (lostFees.length) deleteGroup(legs[0].id, lostFees, row, "fee leg lost: the row has no fee");
    const type = typeOf(row);
    const chain = summBlockchain(row.blockchain);
    if (row.blockchain && !chain) unmappedChains.add(row.blockchain);
    // A sell paying its fee in the asset sold is held by Summ with the fee added to the amount (the fee leg is
    // 'nettedOff'), so that gross amount matches too. A merge makes a sell of a row of another type (bridge-trade-out):
    // the gross amount matches while the leg stays a sell, not when this plan sets its type back
    const settle = (c: Change) => resolve(row.id, base.actionId, c);
    const trade = compare(base, "base", "trade", type.trade)
      .map(settle)
      .filter((c) => c !== null);
    const staysSell = base.trade === "sell" && trade.length === 0;
    const amount = Number(row.baseAmount);
    const gross =
      amount +
      ((type.trade === "sell" || staysSell) && hasFee(row) && sameCurrency(row.feeCurrency, row.baseCurrency)
        ? Number(row.feeAmount)
        : 0);
    const others = [
      ...compare(base, "base", "quantity", sameAmount(base.quantity, gross) ? gross : amount),
      ...compare(base, "base", "timestamp", row.timestamp),
      ...compare(base, "base", "from", row.from),
      ...compare(base, "base", "to", row.to),
      // Summ infers a blank blockchain from the wallet (docs/specs/assets.md), so only a value it holds is compared
      ...(chain && base.blockchain ? compare(base, "base", "blockchain", chain) : []),
      ...(quote
        ? [
            ...compare(quote, "quote", "trade", type.quote as string),
            ...compare(quote, "quote", "quantity", Number(row.quoteAmount)),
          ]
        : []),
      ...(fee ? compare(fee, "fee", "quantity", Number(row.feeAmount)) : []),
      // Every leg of the row moves with its time: Summ splits a leg left at another time into an action of its own
      ...(quote ? compare(quote, "quote", "timestamp", row.timestamp) : []),
      ...(fee ? compare(fee, "fee", "timestamp", row.timestamp) : []),
    ]
      .map(settle)
      .filter((c) => c !== null);
    const changes = [...trade, ...others];
    if (isPaidBack(row)) pricedLater.push([row, base]);
    const rowPrice = isPaidBack(row) ? null : priceChange(row, base);
    const amountOf = (leg: Leg) =>
      Number(changes.find((c) => c.legId === leg.legId && c.field === "quantity")?.desired ?? leg.quantity);
    const { price, match } = quote
      ? tradePrice(row, base, quote, rowPrice, [
          soldAmount({ ...base, quantity: amountOf(base) }, fee ? [{ ...fee, quantity: amountOf(fee) }] : []),
          amountOf(quote),
        ])
      : { price: rowPrice === "holds" ? null : rowPrice, match: undefined };
    if (price) changes.push(price);
    if (changes.length || match)
      plan.edit.push({
        id: row.id,
        filed: isFiled(row.timestamp),
        actionId: base.actionId,
        changes,
        ...(match ? { match } : {}),
      });
  }

  const uploads = new Map<string, UploadEntry>();
  const headers = new Map(input.files.map((f) => [f.name, f.header]));
  const rowFiles = new Map(toUpload.map((r) => [r.id, r.file]));
  for (const row of toUpload) {
    const filed = isFiled(row.timestamp);
    // An L1 wallet's row goes into the account of its protocol: a file of its own per protocol. A row naming neither
    // (a hand-made one) stays in its file, for the THORChain or the Maya account
    const protocol = isProtocolRow(row, managedChains) ? rowProtocol(row) : undefined;
    const file = protocol ? protocolFileName(row.file, protocol) : row.file;
    const key = `${file}|${filed}`;
    const entry = uploads.get(key) ?? { file, filed, ids: [] };
    // One upload file has one header: a hand-made file named with the protocol can hold other columns
    const first = entry.ids.length ? (rowFiles.get(entry.ids[0]) as string) : row.file;
    if (headers.get(first) !== headers.get(row.file))
      throw new Error(
        `${file}: rows of ${first} and ${row.file} go into it, with different headers: give both the same`,
      );
    entry.ids.push(row.id);
    uploads.set(key, entry);
  }
  plan.upload = [...uploads.values()];

  // ---- Categorised rows: Summ's own leg with the row's txid, side and currency, and its amount or the
  // amount plus the fee; else the one leg with its txid, side and currency whatever the amount (Summ may hold
  // the tx gross of a gas the row does not record), the difference reported. Only its type is set
  // Summ's own imports, without the legs Summ made up to pair a send as a transfer (soft-transfer)
  const ownLegs = input.legs.filter(
    (l) => !managedSources.has(l.source) && l.importType !== "manual" && l.importType !== SOFT_TRANSFER,
  );
  // A made-up leg the user named to ignore is ignored by that entry, not as the other side of a categorised row
  const namedToIgnore = new Set(config.ignoreImportLegs.map((m) => m.legId));
  const softLegs = input.legs.filter(
    (l) => l.importType === SOFT_TRANSFER && !IGNORED.has(l.trade) && !namedToIgnore.has(l.legId),
  );
  const feeLegsOf = (leg: Leg) =>
    (legsByAction.get(leg.actionId) ?? []).filter((l) => l.side === "fees" && l.id === leg.id);
  /** The fee Summ keeps on the leg itself when the action has no fee leg for it (Binance Chain imports whose fee leg
   * Summ moved to an action of its own). */
  const inlineFeeOf = (leg: Leg) =>
    leg.feeQuantity !== undefined && feeLegsOf(leg).length === 0
      ? { quantity: leg.feeQuantity, currency: leg.feeCurrency ?? "" }
      : undefined;
  /** How a leg of Summ's import holds a row with a fee in the currency sent: the amount and a fee leg of the row's
   * fee, then the amount with the row's fee on the leg itself, then (Bitcoin-style imports) the amount plus the fee
   * and no fee leg. */
  const shapeRank = (row: Row, leg: Leg): number => {
    if (!hasFee(row) || !sameCurrency(row.feeCurrency, row.baseCurrency)) return 0;
    const fees = feeLegsOf(leg);
    const amount = Number(row.baseAmount);
    const fee = Number(row.feeAmount);
    if (sameAmount(leg.quantity, amount) && fees.length === 1 && sameAmount(fees[0].quantity, fee)) return 3;
    const inline = inlineFeeOf(leg);
    if (
      sameAmount(leg.quantity, amount) &&
      inline &&
      sameCurrency(inline.currency, row.feeCurrency) &&
      sameAmount(inline.quantity, fee)
    )
      return 2;
    // A fee within the amount's tolerance cannot be told from no fee
    if (sameAmount(leg.quantity, amount + fee) && !sameAmount(amount, amount + fee) && fees.length === 0) return 1;
    return 0;
  };
  /** The one leg among several that fit whose shape ranks first, or undefined when none does or two tie. */
  const bestShape = (row: Row, legs: Leg[]): Leg | undefined => {
    const ranked = legs
      .map((l) => ({ l, rank: IGNORED.has(l.trade) ? -1 : shapeRank(row, l) }))
      .sort((a, b) => b.rank - a.rank);
    return ranked[0].rank > 0 && ranked[0].rank > ranked[1].rank ? ranked[0].l : undefined;
  };
  const legClaims = new Map<string, string[]>();
  const categorised: [Row, Leg][] = [];
  const claim = (row: Row, leg: Leg) => {
    categorised.push([row, leg]);
    legClaims.set(leg.legId, [...(legClaims.get(leg.legId) ?? []), row.id]);
  };
  // Rows with no leg of their amount, and the one leg with their txid, side and currency: matched once every
  // exact match has claimed its leg, so a looser fit never takes a leg another row has exactly
  const byTxid: [Row, Leg][] = [];
  const duplicates: { row: Row; best: Leg; others: Leg[] }[] = [];
  for (const row of rows.filter((r) => !isManaged(r, managedChains))) {
    const type = typeOf(row);
    const amount = Number(row.baseAmount);
    const gross = amount + (hasFee(row) && sameCurrency(row.feeCurrency, row.baseCurrency) ? Number(row.feeAmount) : 0);
    const withTxid = ownLegs.filter(
      (l) => l.side === type.side && row.txids.includes(normaliseTxid(l.id)) && holdsCurrency(l, row.baseCurrency),
    );
    const found = withTxid.filter((l) => sameAmount(l.quantity, amount) || sameAmount(l.quantity, gross));
    const filed = isFiled(row.timestamp);
    // Summ may hold the tx twice (a later import of the wallet, with the gas inside the amount): the leg with the
    // row's shape is the row's, the other reported
    const best = found.length > 1 ? bestShape(row, found) : undefined;
    // An import's duplicate the user ignored leaves one leg that fits
    const live = found.filter((l) => !IGNORED.has(l.trade));
    if (found.length === 1) claim(row, found[0]);
    else if (best) {
      claim(row, best);
      duplicates.push({ row, best, others: found.filter((l) => l !== best && !IGNORED.has(l.trade)) });
    } else if (found.length > 1 && live.length === 1) claim(row, live[0]);
    else if (found.length === 0 && withTxid.length === 1) byTxid.push([row, withTxid[0]]);
    // A gas the user split off the leg by hand and ignored: the legs together hold the row's amount, and the one
    // not ignored is the row's
    else if (found.length === 0 && isHandSplit(withTxid, amount, gross))
      byTxid.push([row, withTxid.find((l) => !IGNORED.has(l.trade)) as Leg]);
    else if (found.length > 1) {
      plan.report.push({
        kind: "several-legs",
        filed,
        id: row.id,
        legIds: found.map((l) => l.legId),
        detail: `${found.length} legs of Summ's imports fit the row`,
      });
    } else if (
      row.txids.length &&
      !row.txids.some((t) => ownLegs.some((l) => normaliseTxid(l.id) === t)) &&
      row.txids.some((t) => input.txHashes.has(t))
    ) {
      plan.report.push({
        kind: "not-in-snapshot",
        filed,
        id: row.id,
        txids: row.txids,
        detail: "Summ lists the txid but the snapshot has no detail for it: pull with the run dir",
      });
    } else {
      plan.report.push({
        kind: "no-leg",
        filed,
        id: row.id,
        txids: row.txids,
        detail: row.txids.length
          ? "no leg of Summ's imports has the row's txid, side, currency and amount"
          : "the row's description has no txid",
      });
    }
  }
  const fallbacks = new Map<string, Row[]>();
  for (const [row, leg] of byTxid) fallbacks.set(leg.legId, [...(fallbacks.get(leg.legId) ?? []), row]);
  for (const [row, leg] of byTxid) {
    const filed = isFiled(row.timestamp);
    if (legClaims.has(leg.legId)) {
      plan.report.push({
        kind: "no-leg",
        filed,
        id: row.id,
        txids: row.txids,
        detail: `the one leg with the row's txid, side and currency (${leg.quantity}) fits another row exactly`,
      });
      continue;
    }
    const rivals = (fallbacks.get(leg.legId) as Row[]).filter((r) => r.id !== row.id);
    if (rivals.length) {
      plan.report.push({
        kind: "no-leg",
        filed,
        id: row.id,
        txids: row.txids,
        legIds: [leg.legId],
        detail: `the one leg with the row's txid, side and currency (${leg.quantity}) is the only one for ${rivals.map((r) => r.id).join(", ")} too, at no row's amount: not guessed`,
      });
      continue;
    }
    claim(row, leg);
    // The difference beyond the nearer of the row's amount and its amount plus a fee in the same currency
    const amount = Number(row.baseAmount);
    const gross = amount + (hasFee(row) && sameCurrency(row.feeCurrency, row.baseCurrency) ? Number(row.feeAmount) : 0);
    const near = Math.abs(leg.quantity - gross) < Math.abs(leg.quantity - amount) ? gross : amount;
    const diff = Number((leg.quantity - near).toFixed(10));
    const of =
      near === amount ? `the row's ${row.baseAmount}` : `the row's ${row.baseAmount} plus its fee ${row.feeAmount}`;
    plan.report.push({
      kind: "fee",
      filed,
      id: row.id,
      legIds: [leg.legId],
      detail: `matched by txid: Summ's leg holds ${Number(leg.quantity.toFixed(10))} ${leg.currency}, ${diff > 0 ? "+" : ""}${diff} beyond ${of}; the amount is not edited`,
    });
  }
  // Reported once every row has claimed its leg: a leg another row takes is that row's, not a duplicate
  for (const { row, best, others } of duplicates) {
    const unclaimed = others.filter((l) => !legClaims.has(l.legId));
    if (!unclaimed.length) continue;
    plan.report.push({
      kind: "duplicate-leg",
      filed: isFiled(row.timestamp),
      id: row.id,
      legIds: unclaimed.map((l) => l.legId),
      detail: `Summ's imports hold the tx ${unclaimed.length + 1} times: the leg with the row's shape (${best.quantity} ${best.currency}${feeLegsOf(best).length ? " and a fee leg" : inlineFeeOf(best) ? " and a fee on the leg" : ", no fee leg"}) is the row's; ${unclaimed.map((l) => `${l.quantity} ${l.currency} (${l.trade})`).join(", ")} may count it twice: resolve it in Summ`,
    });
  }
  // A protocol row's fee left out counts only where Summ's import holds its request: reported when no leg of the
  // imports has the row's txid in the fee's currency
  const kept = new Set(rows.map((r) => r.id));
  for (const row of requestGas.filter((r) => kept.has(r.id))) {
    const filed = isFiled(row.timestamp);
    if (ownLegs.some((l) => row.txids.includes(normaliseTxid(l.id)) && sameCurrency(l.currency, row.feeCurrency)))
      continue;
    if (row.txids.some((t) => input.txHashes.has(t))) {
      plan.report.push({
        kind: "not-in-snapshot",
        filed,
        id: row.id,
        txids: row.txids,
        detail: "Summ lists the txid but the snapshot has no detail for it: pull with the run dir",
      });
    } else {
      plan.report.push({
        kind: "fee",
        filed,
        id: row.id,
        txids: row.txids,
        detail: `the row's fee of ${row.feeAmount} ${row.feeCurrency} is its request's gas, uploaded without it, but no leg of Summ's imports has its txid in ${row.feeCurrency}: the gas is counted nowhere`,
      });
    }
  }
  // ---- Collateral paid back (spec: Prices, Collateral paid back), once every deposit has its leg
  /** The leg whose price is the deposit's value, or why there is none. */
  function depositLeg(row: Row): Leg | string {
    let leg: Leg | undefined;
    if (isManaged(row, managedChains)) {
      if (toUpload.includes(row)) return "is not in Summ as the run has it";
      const shape = shapeOf(row, matched.get(row.id) ?? []);
      leg = typeof shape === "string" ? undefined : shape.base;
    } else {
      leg = categorised.find(([r]) => r.id === row.id)?.[1];
      if (leg && (legClaims.get(leg.legId) as string[]).length > 1) leg = undefined;
    }
    if (!leg) return "is not matched to just one leg in Summ";
    const { legId, price } = leg;
    const set = setPrices.get(row.id);
    const edited =
      plan.edit.some((e) => e.changes.some((c) => c.legId === legId && c.field === "price")) ||
      (set !== undefined && !sameValue(price ?? 0, set)) ||
      misidentified(leg) !== undefined;
    if (edited) return "has a price edit of its own to wait for";
    return price ? leg : "has no price in Summ";
  }
  if (config.collateralWithdrawalCostBase === "deposit-value") {
    // What THORChain keeps of the collateral (outbound fee, slip) is less than this share, but for a very small loan:
    // with more left over, a deposit is probably another loan's, whose repayment the run lacks
    const MOST_KEPT = 0.1;
    const ofLoans = (type: string, wallet: "from" | "to") =>
      rows
        .filter((r) => r.type === type)
        .map((row) => ({
          row,
          loan: `${row.baseCurrency} ${row[wallet]}`.toLowerCase(),
          time: Date.parse(row.timestamp),
        }));
    const deposits = ofLoans("collateral-deposit", "from");
    const withdrawals = ofLoans("collateral-withdrawal", "to");
    for (const { row, loan, time } of withdrawals.filter((w) => isPaidBack(w.row))) {
      if (collateralLeft) {
        collateral.set(row.id, collateralLeft);
        continue;
      }
      // A wallet has one loan per collateral: a deposit adds to it, and paying collateral back closes it
      const closed = Math.max(
        -Infinity,
        ...withdrawals.filter((w) => w.loan === loan && w.time < time).map((w) => w.time),
      );
      const own = deposits.filter((d) => d.loan === loan && d.time > closed && d.time < time).map((d) => d.row);
      const amount = own.reduce((sum, d) => sum + Number(d.baseAmount), 0);
      const back = Number(row.baseAmount);
      const short = !(back > 0) || (amount < back && !sameValue(amount, back));
      if (short || back < amount * (1 - MOST_KEPT)) {
        collateral.set(
          row.id,
          `the run's deposits since the loan before are ${Number(amount.toFixed(10))} ${row.baseCurrency}, ${short ? "less" : "far more"} than the ${row.baseAmount} paid back, so a ${short ? "deposit" : "repayment"} may be missing from the run`,
        );
        continue;
      }
      const legs = own.map((d) => [d, depositLeg(d)] as const);
      const why = legs.flatMap(([d, leg]) => (typeof leg === "string" ? [`its deposit ${d.id} ${leg}`] : []));
      if (why.length) {
        collateral.set(row.id, why.join("; "));
        continue;
      }
      const priced = legs.map(([d, leg]) => ({
        id: d.id,
        amount: Number(d.baseAmount),
        price: (leg as Leg).price as number,
      }));
      const value = priced.reduce((sum, d) => sum + d.amount * d.price, 0);
      collateral.set(row.id, { price: Number((value / back).toPrecision(12)), deposits: priced });
    }
    for (const [row, base] of pricedLater) {
      const change = priceChange(row, base);
      if (!change || change === "holds") continue;
      const entry = plan.edit.find((e) => e.id === row.id);
      if (entry) entry.changes.push(change);
      else plan.edit.push({ id: row.id, filed: isFiled(row.timestamp), actionId: base.actionId, changes: [change] });
    }
  }

  for (const [row, leg] of categorised) {
    const filed = isFiled(row.timestamp);
    const rowIds = legClaims.get(leg.legId) as string[];
    if (rowIds.length > 1) {
      plan.report.push({
        kind: "leg-claimed-twice",
        filed,
        id: row.id,
        legIds: [leg.legId],
        detail: `the leg fits rows ${rowIds.join(", ")}`,
      });
      continue;
    }
    const changes: Change[] = [...compare(leg, "base", "trade", typeOf(row).trade)];
    // A token Summ's import got wrong is put right, so its price and cost base are the run currency's
    const wrong = misidentified(leg);
    if (wrong) changes.push(...compare(leg, "base", "currencyId", wrong.id));
    const feeLegs = feeLegsOf(leg);
    const inline = inlineFeeOf(leg);
    if (hasFee(row) && shapeRank(row, leg) !== 1) {
      // Summ's import read the fee from the chain; the row's may be a source's estimate (THORNode's gas of an EVM
      // inbound is its max fee), so a difference is reported, never edited. A leg of the amount plus the fee
      // with no fee leg (a Bitcoin-style import) holds the row's fee: nothing to report
      if (feeLegs.length === 1 && sameCurrency(feeLegs[0].currency, row.feeCurrency)) {
        if (!sameAmount(feeLegs[0].quantity, Number(row.feeAmount)))
          plan.report.push({
            kind: "fee",
            filed,
            id: row.id,
            legIds: [feeLegs[0].legId],
            detail: `Summ's import holds a fee of ${Number(feeLegs[0].quantity.toFixed(12))} ${feeLegs[0].currency}, the row ${row.feeAmount}; the fee is not edited`,
          });
      } else if (inline && sameCurrency(inline.currency, row.feeCurrency)) {
        if (!sameAmount(inline.quantity, Number(row.feeAmount)))
          plan.report.push({
            kind: "fee",
            filed,
            id: row.id,
            legIds: [leg.legId],
            detail: `Summ's import holds a fee of ${Number(inline.quantity.toFixed(12))} ${inline.currency} on the leg, the row ${row.feeAmount}; the fee is not edited`,
          });
      } else
        plan.report.push({
          kind: "fee",
          filed,
          id: row.id,
          legIds: feeLegs.map((l) => l.legId),
          detail: `the row has a fee of ${row.feeAmount} ${row.feeCurrency}; Summ has ${feeLegs.length} fee legs${feeLegs.length === 1 ? ` in ${feeLegs[0].currency}` : ""}`,
        });
    } else if (feeLegs.some((l) => l.quantity !== 0)) {
      plan.report.push({
        kind: "fee",
        filed,
        id: row.id,
        legIds: feeLegs.map((l) => l.legId),
        detail: "the row has no fee; Summ has a fee leg",
      });
    } else if (inline) {
      plan.report.push({
        kind: "fee",
        filed,
        id: row.id,
        legIds: [leg.legId],
        detail: "the row has no fee; Summ has a fee on the leg",
      });
    }
    const resolved = changes.map((c) => resolve(row.id, leg.actionId, c)).filter((c): c is Change => c !== null);
    // The other side of a swap: valued at the swap's own price, as the row says. Its amount and fee are the import's
    // Any other row has a price only when the user set one, now or before, or for collateral paid back
    const swap = SWAP_TYPES.has(row.type);
    const price =
      swap || setPrices.has(row.id) || collateral.has(row.id) || lastPriceLine(leg.legId)?.local
        ? priceChange(row, leg, swap)
        : null;
    if (price && price !== "holds") resolved.push(price);
    // A row that is not a plain send or receive leaves Summ's made-up other side of the transfer counted
    // on its own once categorised: it is ignored
    const trade = typeOf(row).trade;
    const ignore =
      trade === "withdrawal" || trade === "deposit"
        ? []
        : softLegs
            .filter((l) => row.txids.includes(normaliseTxid(l.id)) && sameCurrency(l.currency, leg.currency))
            .map((l) => l.legId);
    if (resolved.length || ignore.length) {
      plan.categorise.push({
        id: row.id,
        filed,
        actionId: leg.actionId,
        changes: resolved,
        ...(ignore.length ? { ignore } : {}),
      });
    }
  }

  // Made-up legs an apply left in place: counted on their own until ignored. A leg gone, or ignored, is no longer one
  for (const left of input.leftLegs ?? []) {
    const leg = input.legs.find((l) => l.legId === left.legId);
    if (!leg || IGNORED.has(leg.trade)) continue;
    plan.report.push({
      kind: "made-up-left",
      filed: isFiled(leg.timestamp),
      ...(left.id === null ? {} : { id: left.id }),
      legIds: [left.legId],
      detail: `Summ made this leg up to pair a transfer, so it counts on its own, and apply could not ignore it (plan ${left.plan}): ${left.reason}`,
    });
  }

  // Copies a later import made of a tx Summ already held (spec: Copies a later import made): reported for the user to
  // decide. The side to ignore is the one that stands alone in its action (apart from fees and legs Summ made up): the
  // copy, else the original with the legs made up to pair it; with both paired, or a run row or manual entry on the
  // side, nothing is offered (ignoreImportLegs would refuse it, or it would unpair a real transfer)
  const amountOf = (l: Leg) => Number(l.quantity.toFixed(10));
  // A leg already named to ignore is decided: not reported again
  const describe = (ls: Leg[]) =>
    ls
      .map((l) => `${amountOf(l)} ${l.currency} (${l.side}, ${l.trade}, leg ${l.legId}, ${createdOf(l).slice(0, 10)})`)
      .join(", ");
  // isCopy: every fee of the copy's action goes with it; beside an earlier leg only the fees Summ made up do
  const sideToIgnore = (side: Leg[], isCopy: boolean): { legs: Leg[] } | { why: string } => {
    const named = new Set(side.map((l) => l.legId));
    // A manual entry beside it counts even when ignored, as ignoreImportLegs counts it
    const mates = input.legs.filter((o) => side.some((l) => l.actionId === o.actionId) && !named.has(o.legId));
    const others = side
      .flatMap((l) =>
        input.legs.filter((o) => o.actionId === l.actionId && !named.has(o.legId) && !IGNORED.has(o.trade)),
      )
      .filter((o, i, all) => all.findIndex((x) => x.legId === o.legId) === i);
    // Legs made up to pair it go with it, and the fees that would count on their own without it
    const madeUp = others.filter(
      (o) =>
        !namedToIgnore.has(o.legId) &&
        (o.importType === SOFT_TRANSFER || (o.side === "fees" && (isCopy || o.importType === "assumed-fee"))),
    );
    if (mates.some((o) => o.importType === "manual")) return { why: "a manual entry is in its action" };
    const txid = normaliseTxid(side[0].id);
    if (TXID.test(txid) && input.legs.some((o) => o.importType === "manual" && txidsNamedBy(o).includes(txid)))
      return { why: "a manual entry names its tx" };
    if (others.some((o) => o.side !== "fees" && o.importType !== SOFT_TRANSFER))
      return { why: "it is paired in its action" };
    const legs = [...side, ...madeUp];
    const claimed = legs.find((l) => legClaims.has(l.legId));
    if (claimed) return { why: `run row ${legClaims.get(claimed.legId)?.[0]} stands on leg ${claimed.legId}` };
    return { legs };
  };
  const line = (l: Leg, why: string) =>
    JSON.stringify({ legId: l.legId, currency: l.currency, quantity: amountOf(l), reason: why });
  for (const { copies, originals } of importCopies(
    input.legs.filter((l) => !namedToIgnore.has(l.legId)),
    managedSources,
  )) {
    const filed = copies.some((l) => isFiled(l.timestamp));
    const reasonOf = (l: Leg, twins: Leg[], how: string) => {
      const twin = twins.find((t) => sameCopy(t, l));
      if (twin) return `${how} ${twin.legId}`;
      return l.importType === SOFT_TRANSFER
        ? "made up to pair a leg imported twice"
        : "fee beside a leg imported twice";
    };
    const copy = sideToIgnore(copies, true);
    const original = "legs" in copy ? copy : sideToIgnore(originals, false);
    const advice =
      "legs" in copy
        ? `To ignore the copy, add to ignoreImportLegs: ${copy.legs.map((l) => line(l, reasonOf(l, originals, "copy of"))).join(", ")}`
        : "legs" in original
          ? `The copy cannot be ignored (${"why" in copy ? copy.why : ""}); the earlier legs can (paired with nothing, or only with legs Summ made up): to ignore those instead, add to ignoreImportLegs: ${original.legs.map((l) => line(l, reasonOf(l, copies, "copied by"))).join(", ")}`
          : `Neither side can simply be ignored (the copy: ${copy.why}; the earlier legs: ${original.why}): resolve the pairing in Summ, then plan again`;
    plan.report.push({
      kind: "import-copy",
      filed,
      legIds: copies.map((l) => l.legId),
      txids: [normaliseTxid(copies[0].id)],
      detail: `a later import holds again ${describe(copies)} of legs it already had (${describe(originals)}): the tx may count twice. ${advice}`,
    });
  }

  // One event two imports hold (spec: One event from two imports), e.g. an exchange's API and a CSV of it: reported
  // with the lines that would ignore each side that stands alone. Which import to keep is the user's rule, so both are
  // offered
  for (const { a, b } of exchangeCopies(
    input.legs.filter((l) => !namedToIgnore.has(l.legId)),
    managedSources,
  )) {
    const option = (side: Leg[], other: Leg[]) => {
      const can = sideToIgnore(side, true);
      const what = `${side[0].importType} (${createdOf(side[0]).slice(0, 10)})`;
      if (!("legs" in can)) return `${what} cannot simply be ignored (${can.why})`;
      // Its fees go with it: when the other side holds no fee (of any currency, as a fee leg or on the leg), the fee
      // would then count nowhere
      const holdsFee = (l: Leg) =>
        Number(l.feeQuantity) > 0 ||
        input.legs.some(
          (f) => f.actionId === l.actionId && f.side === "fees" && !IGNORED.has(f.trade) && !namedToIgnore.has(f.legId),
        );
      const dropsFee = can.legs.some((l) => l.side === "fees" || Number(l.feeQuantity) > 0) && !other.some(holdsFee);
      const note = dropsFee
        ? " (its fee goes with it and the other side holds none, so the fee would count nowhere)"
        : "";
      return `to ignore ${what}${note}, add to ignoreImportLegs: ${can.legs.map((l) => line(l, `${l.side === "fees" ? "fee beside a" : "a"} leg held twice by two imports (the other: ${other[0].legId})`)).join(", ")}`;
    };
    plan.report.push({
      kind: "exchange-copy",
      filed: [...a, ...b].some((l) => isFiled(l.timestamp)),
      legIds: [...a, ...b].map((l) => l.legId),
      txids: [...new Set([...a, ...b].map((l) => normaliseTxid(l.id)).filter((t) => t !== ""))],
      detail: `two imports hold one event at ${accountOf(a[0])}: ${describe(a)} and ${describe(b)}, within two hours: it may count twice. Keep one: ${option(a, b)}; or ${option(b, a)}`,
    });
  }

  // Manual entries the user named: first in the plan, so what they stood in for sees them gone. A wrong or changed
  // entry stops the plan: the user named something else. An entry that cannot go excuses nothing, so what it held
  // stays held.
  const namedManual = new Set<string>();
  const manualGroups = new Map<string, Leg[]>();
  for (const m of config.deleteManualEntries) {
    const leg = input.legs.find((l) => l.legId === m.legId);
    if (!leg) {
      plan.notes.push(
        `deleteManualEntries: leg ${m.legId} is not in the snapshot: remove its line if it is deleted, else pull again`,
      );
      continue;
    }
    if (leg.importType !== "manual") {
      throw new Error(`deleteManualEntries: leg ${m.legId} is not a manual entry (import type ${leg.importType})`);
    }
    if (!sameCurrency(leg.currency, m.currency) || !sameAmount(leg.quantity, m.quantity)) {
      throw new Error(
        `deleteManualEntries: leg ${m.legId} holds ${leg.quantity} ${leg.currency}, the config says ${m.quantity} ${m.currency}`,
      );
    }
    manualGroups.set(leg.actionId, [...(manualGroups.get(leg.actionId) ?? []), leg]);
  }
  // What keeps an entry from going. One that cannot go keeps them all: it could name what another stands in for
  const allNamed = new Set(config.deleteManualEntries.map((m) => m.legId));
  const blockers = new Map(
    [...manualGroups].map(([actionId, legs]) => {
      const txids = [...new Set([...txidsOf(legs), ...legs.flatMap(txidsNamedBy)])].filter((t) => !/^0+$/.test(t));
      const unnamed = input.legs.filter(
        (l) =>
          l.importType === "manual" &&
          !allNamed.has(l.legId) &&
          (l.actionId === actionId || txidsNamedBy(l).some((t) => txids.includes(t))),
      );
      const onHold = config.hold.find((h) =>
        h.txid === undefined
          ? legs.some((l) => l.id === h.id) || !!rows.find((r) => r.id === h.id)?.txids.some((t) => txids.includes(t))
          : txids.includes(normaliseTxid(h.txid)),
      );
      const reason = unnamed.length
        ? `another manual entry is in its action or names its tx (${unnamed.map((l) => `${l.quantity} ${l.currency}`).join(", ")}): name it too, or resolve it in Summ`
        : onHold?.reason;
      return [actionId, { txids, reason, kind: unnamed.length ? ("manual-pairing" as const) : ("hold" as const) }];
    }),
  );
  const anyBlocked = [...blockers.values()].some((b) => b.reason !== undefined);
  const rowDeletes = plan.delete;
  plan.delete = [];
  for (const [actionId, legs] of manualGroups) {
    const legIds = legs.map((l) => l.legId);
    const { txids, reason, kind } = blockers.get(actionId)!;
    if (anyBlocked) {
      plan.held.push({
        kind: reason === undefined ? "manual-pairing" : kind,
        filed: legs.some((l) => isFiled(l.timestamp)),
        id: null,
        summId: legs[0].id,
        legIds,
        reason: reason ?? "another entry in deleteManualEntries cannot go, and none goes until it can",
        held: ["delete (named in deleteManualEntries)"],
      });
      continue;
    }
    const reasons = config.deleteManualEntries.filter((m) => legIds.includes(m.legId)).map((m) => m.reason);
    const matched = (input.history.get(actionId) ?? []).some((h) => h.includes("transactionMatching"));
    deleteGroup(
      legs[0].id,
      legs,
      null,
      `manual entry: ${[...new Set(reasons)].join("; ")}${matched ? " (Summ's matcher changed this action: the entry may be guarding a pairing)" : ""}`,
    );
    Object.assign(plan.delete[plan.delete.length - 1], { manual: true, txids });
    legIds.forEach((id) => namedManual.add(id));
  }
  if (new Set(plan.delete.map((d) => d.filed)).size > 1) {
    throw new Error(
      "deleteManualEntries: names both filed and current-year entries, and a run covers one: name one kind at a time",
    );
  }
  plan.delete.push(...rowDeletes);

  // ---- Held: nothing is planned for a row the config holds (a decision pending outside the sync), nor for the rows
  // of an event (rows linked by a shared txid) when a Summ action of theirs holds a manual entry, or a manual entry
  // names one of their txids: the user's own pairing or stand-in, which a delete, a split, an upload or a categorise
  // beside it could break or double. Listed instead.
  const holdOf = new Map<string, HeldEntry>();
  const runRows = new Map(rows.map((r) => [r.id, r]));
  for (const h of config.hold) {
    if (h.txid !== undefined) {
      const txid = normaliseTxid(h.txid);
      const named = rows.filter((r) => r.txids.includes(txid));
      for (const row of named.filter((r) => !holdOf.has(r.id)))
        holdOf.set(row.id, { kind: "hold", filed: isFiled(row.timestamp), id: row.id, reason: h.reason, held: [] });
      if (!named.length) plan.notes.push(`hold: no row with txid ${txid} in the run`);
      continue;
    }
    const row = runRows.get(h.id);
    if (row) holdOf.set(h.id, { kind: "hold", filed: isFiled(row.timestamp), id: h.id, reason: h.reason, held: [] });
    else if ((!STABLE_ID.test(h.id) || inScope(h.id.slice(0, 24))) && !input.legs.some((l) => l.id === h.id))
      plan.notes.push(`hold: no row ${h.id} in the run`);
  }
  const manualIn = (actionIds: string[]) =>
    [...new Set(actionIds)].flatMap((a) =>
      (legsByAction.get(a) ?? []).filter((l) => l.importType === "manual" && !namedManual.has(l.legId)),
    );
  const pairingReason = (manual: Leg[]) =>
    `a manual entry is in a Summ action of this event or names its txid (${manual.map((l) => `${l.quantity} ${l.currency}`).join(", ")}): the user's pairing; resolve it in Summ`;
  const manualNaming = new Map<string, Leg[]>();
  for (const leg of input.legs.filter((l) => l.importType === "manual" && !namedManual.has(l.legId))) {
    for (const t of txidsNamedBy(leg)) manualNaming.set(t, [...(manualNaming.get(t) ?? []), leg]);
  }
  const legsOfRow = new Map(matched);
  for (const [row, leg] of categorised) legsOfRow.set(row.id, [...(legsOfRow.get(row.id) ?? []), leg]);
  const rowsByTxid = new Map<string, Row[]>();
  // A placeholder txid (all zeros, as in some old exports' outbounds) links nothing
  for (const r of rows)
    for (const t of r.txids.filter((x) => !/^0+$/.test(x))) rowsByTxid.set(t, [...(rowsByTxid.get(t) ?? []), r]);
  const seen = new Set<string>();
  const eventOf = new Map<string, Row[]>();
  for (const start of rows) {
    if (seen.has(start.id)) continue;
    seen.add(start.id);
    const event: Row[] = [];
    for (const queue = [start]; queue.length;) {
      const r = queue.pop() as Row;
      event.push(r);
      for (const o of r.txids.flatMap((t) => rowsByTxid.get(t) ?? [])) {
        if (seen.has(o.id)) continue;
        seen.add(o.id);
        queue.push(o);
      }
    }
    for (const r of event) eventOf.set(r.id, event);
    const actions = [
      ...event.flatMap((r) => (legsOfRow.get(r.id) ?? []).map((l) => l.actionId)),
      ...plan.delete.filter((d) => d.id !== null && event.some((r) => r.id === d.id)).flatMap((d) => d.actionIds),
    ];
    const named = event.flatMap((r) =>
      r.txids.filter((t) => !/^0+$/.test(t)).flatMap((t) => manualNaming.get(t) ?? []),
    );
    const manual = [...new Map([...manualIn(actions), ...named].map((l) => [l.legId, l])).values()];
    if (!manual.length) continue;
    for (const r of event) {
      if (!holdOf.has(r.id))
        holdOf.set(r.id, {
          kind: "manual-pairing",
          filed: isFiled(r.timestamp),
          id: r.id,
          legIds: manual.map((l) => l.legId),
          reason: pairingReason(manual),
          held: [],
        });
    }
  }
  const fields = (e: EditEntry) =>
    [
      ...e.changes.map((c) => `${c.leg} ${c.field} ${c.summ} -> ${c.desired}${c.local ? " (local)" : ""}`),
      ...(e.match ? [`quote price ${e.match.summ} -> the base leg's value`] : []),
      ...(e.ignore ?? []).map((l) => `ignore made-up leg ${l}`),
    ].join("; ");
  const legById = new Map(input.legs.map((l) => [l.legId, l]));
  const legsOf = (legIds: string[]) => legIds.map((id) => legById.get(id) as Leg);
  const holdOfLegs = (d: DeleteEntry): Hold | undefined =>
    config.hold.find((h) =>
      h.txid === undefined ? h.id === d.summId : txidsOf(legsOf(d.legIds)).includes(normaliseTxid(h.txid)),
    );
  plan.delete = plan.delete.filter((d) => {
    if (d.manual) return true; // Checked where it was named
    const h = d.id !== null ? holdOf.get(d.id) : undefined;
    const gone = d.id === null ? holdOfLegs(d) : undefined;
    if (h) h.held.push(`delete (${d.reason})`);
    else if (gone) {
      // A held row that left the run: its legs stay until the hold is lifted
      plan.held.push({
        kind: "hold",
        filed: d.filed,
        id: null,
        summId: d.summId,
        legIds: d.legIds,
        reason: gone.reason,
        held: [`delete (${d.reason})`],
      });
      return false;
    } else if (d.id === null) {
      const manual = [
        ...new Map(
          [...manualIn(d.actionIds), ...(d.txids ?? []).flatMap((t) => manualNaming.get(t) ?? [])].map((l) => [
            l.legId,
            l,
          ]),
        ).values(),
      ];
      if (manual.length)
        plan.held.push({
          kind: "manual-pairing",
          filed: d.filed,
          id: null,
          summId: d.summId,
          legIds: manual.map((l) => l.legId),
          reason: pairingReason(manual),
          held: [`delete (${d.reason})`],
        });
      return !manual.length;
    }
    return !h;
  });
  // Legs with no row in the run, of a record the run could not map (unsupported, failed, or no rows with a warning; in unmapped.json): their
  // row is missing because the run failed on it, not because it is gone. Matched by one of the record's times, which a
  // row ID starts with, or by a txid: a match too many keeps legs, one too few would delete them
  const unmappedRecords = input.unmapped ?? [];
  const unmappedAt = new Map(unmappedRecords.flatMap((u) => u.times.map((t) => [t, u] as const)));
  const unmappedTx = new Map(unmappedRecords.flatMap((u) => u.txids.map((t) => [t, u] as const)));
  plan.delete = plan.delete.filter((d) => {
    if (d.manual || d.id !== null) return true;
    const u =
      (STABLE_ID.test(d.summId) ? unmappedAt.get(d.summId.slice(0, 24)) : undefined) ??
      (d.txids ?? []).map((t) => unmappedTx.get(t)).find((x) => x !== undefined);
    if (!u) return true;
    plan.held.push({
      kind: "unmapped",
      filed: d.filed,
      id: null,
      summId: d.summId,
      legIds: d.legIds,
      reason: `the run could not map ${u.record} (${u.kind}: ${u.reason}), so it has no row for these legs: they stay until a run maps it`,
      held: [`delete (${d.reason})`],
    });
    return false;
  });
  if (input.unmapped === null && plan.delete.some((d) => d.id === null && !d.manual))
    plan.notes.push(
      "the run has no unmapped.json (made by an older exporter): a delete of legs with no row cannot be checked against the records it could not map; read its failures/ and unsupported/, or export again",
    );
  for (const [section, label] of [
    ["edit", "edit"],
    ["categorise", "categorise"],
  ] as const) {
    plan[section] = plan[section].filter((e) => {
      const h = holdOf.get(e.id);
      if (h) h.held.push(`${label} ${fields(e)}`);
      return !h;
    });
  }
  for (const u of plan.upload) {
    for (const id of u.ids) holdOf.get(id)?.held.push(`upload into ${u.file}`);
    u.ids = u.ids.filter((id) => !holdOf.has(id));
  }
  plan.upload = plan.upload.filter((u) => u.ids.length);
  // A row held whole has its price's entry in with the rest
  for (const h of priceHeld) {
    const whole = holdOf.get(h.id as string);
    if (whole) whole.held.push(...h.held);
    else plan.held.push(h);
  }
  plan.held.unshift(...[...holdOf.values()].filter((h) => h.kind === "hold" || h.held.length));

  // ---- Foreign pairs: a managed row Summ paired with a leg of its own imports that no row of the row's event names.
  // Summ's matcher can take any leg of about the row's value (a bridge receive for a swap's payout) and retype it;
  // the plan sees nothing else wrong there (the leg is no row's), so it is reported with the matcher's changes.
  // Not for a held row (held by the config or in a manual-pairing event: left alone on purpose), nor for a leg that is the event's own categorised
  // row without its txid (a payout the exporter could not name): the same side, currency and amount
  const claimedRows = new Set(categorised.map(([r]) => r.id));
  for (const [id, legs] of matched) {
    if (holdOf.has(id)) continue;
    const event = eventOf.get(id) as Row[];
    const named = new Set(event.flatMap((r) => r.txids));
    const unnamed = event.filter((r) => !isManaged(r, managedChains) && !claimedRows.has(r.id));
    const actionIds = [...new Set(legs.map((l) => l.actionId))];
    const foreign = actionIds
      .flatMap((a) => legsByAction.get(a) ?? [])
      .filter(
        (l) =>
          !managedSources.has(l.source) &&
          l.importType !== "manual" &&
          l.importType !== SOFT_TRANSFER &&
          !IGNORED.has(l.trade),
      )
      // Only a leg with an on-chain txid: an exchange's own record (no txid) pairs with a send to it and no row names it
      .filter(
        (l) =>
          /^[0-9a-f]{64}$/.test(normaliseTxid(l.id)) &&
          !/^0+$/.test(normaliseTxid(l.id)) &&
          !named.has(normaliseTxid(l.id)),
      )
      .filter(
        (l) =>
          !unnamed.some(
            (r) =>
              typeOf(r).side === l.side &&
              sameCurrency(r.baseCurrency, l.currency) &&
              sameAmount(l.quantity, Number(r.baseAmount)),
          ),
      );
    if (!foreign.length) continue;
    const matcher = actionIds
      .flatMap((a) => input.history.get(a) ?? [])
      .filter((h) => h.includes("transactionMatching"));
    const row = rowsById.get(id) as Row;
    plan.report.push({
      kind: "foreign-pair",
      filed: isFiled(row.timestamp),
      id,
      legIds: foreign.map((l) => l.legId),
      txids: [...new Set(foreign.map((l) => normaliseTxid(l.id)))],
      detail: `Summ paired the row with ${foreign.map((l) => `${l.trade} ${l.quantity} ${l.currency} (tx ${l.id})`).join(", ")}, which no row of its event names${matcher.length ? `; its matcher changed: ${matcher.join("; ")}` : ""}. Categorise the row's own other side first, then set the leg back`,
    });
  }

  // ---- Manual entries repeating a row's txid
  const txidRows = new Map<string, string>();
  for (const row of rows) for (const t of row.txids) txidRows.set(t, row.id);
  for (const leg of input.legs.filter((l) => l.importType === "manual" && !namedManual.has(l.legId))) {
    for (const txid of txidsNamedBy(leg)) {
      const id = txidRows.get(txid);
      if (id)
        plan.report.push({
          kind: "manual-entry",
          filed: isFiled(leg.timestamp),
          id,
          legIds: [leg.legId],
          txids: [txid],
          detail: "a manual entry names the row's txid",
        });
    }
  }

  // ---- Overrides whose row is gone from the run
  const runIds = new Set(rows.map((r) => r.id));
  for (const override of overrides) if (!runIds.has(override.id)) plan.overridden.push({ kind: "gone", override });

  // ---- What apply re-checks manual entries against
  const rowOf = new Map(rows.map((r) => [r.id, r]));
  for (const e of [...plan.edit, ...plan.categorise]) {
    const txids = (rowOf.get(e.id)?.txids ?? []).filter((t) => !/^0+$/.test(t));
    if (txids.length) e.txids = txids;
  }

  // ---- Import legs the user named to ignore: whatever the scope, as for deleteManualEntries. A wrong or changed entry
  // stops the plan: the user named something else
  const planned = new Set([
    ...plan.delete.flatMap((d) => [
      ...d.legIds,
      // The made-up legs beside a delete, which apply ignores with it
      ...(d.others ?? []).filter((o) => o.importType === "soft-transfer").map((o) => o.legId),
    ]),
    ...[...plan.edit, ...plan.categorise].flatMap((e) => [
      ...e.changes.map((c) => c.legId),
      ...(e.ignore ?? []),
      ...(e.match ? [e.match.legId] : []),
    ]),
  ]);
  const ignore: EditEntry[] = [];
  const toIgnore = new Set(config.ignoreImportLegs.map((m) => m.legId));
  const manualLegs = input.legs.filter((l) => l.importType === "manual");
  for (const m of config.ignoreImportLegs) {
    const leg = input.legs.find((l) => l.legId === m.legId);
    if (!leg) {
      plan.notes.push(
        `ignoreImportLegs: leg ${m.legId} is not in the snapshot: remove its line if it is gone, else pull again`,
      );
      continue;
    }
    if (managedSources.has(leg.source) || leg.importType === "manual") {
      throw new Error(
        `ignoreImportLegs: leg ${m.legId} is not an import's leg (source ${leg.source}, import type ${leg.importType})`,
      );
    }
    if (!sameCurrency(leg.currency, m.currency) || !sameAmount(leg.quantity, m.quantity)) {
      throw new Error(
        `ignoreImportLegs: leg ${m.legId} holds ${leg.quantity} ${leg.currency}, the config says ${m.quantity} ${m.currency}`,
      );
    }
    if (planned.has(m.legId)) throw new Error(`ignoreImportLegs: leg ${m.legId} is also in this plan's other entries`);
    // A run row stands on it (held or not): ignoring it would drop the row's own disposal or receipt
    if (legClaims.has(m.legId)) {
      throw new Error(`ignoreImportLegs: leg ${m.legId} is the leg of run row ${legClaims.get(m.legId)?.join(", ")}`);
    }
    const txid = normaliseTxid(leg.id);
    const mates = (legsByAction.get(leg.actionId) ?? []).filter((l) => l.legId !== leg.legId);
    // The user's own pairing: as anywhere else, a manual entry beside it or naming its tx is theirs to resolve
    const manual = [
      ...mates.filter((l) => l.importType === "manual"),
      ...(TXID.test(txid) ? manualLegs.filter((l) => txidsNamedBy(l).includes(txid)) : []),
    ];
    if (manual.length) {
      throw new Error(
        `ignoreImportLegs: leg ${m.legId} has a manual entry beside it or naming its tx (${manual.map((l) => `${l.quantity} ${l.currency}`).join(", ")}): resolve that in Summ, or name it in deleteManualEntries`,
      );
    }
    // Ignoring one side of a transfer leaves the other counted alone, as a lone send or receive
    const partner = mates.filter(
      (l) =>
        l.side !== "fees" &&
        leg.side !== "fees" &&
        l.side !== leg.side &&
        !IGNORED.has(l.trade) &&
        !toIgnore.has(l.legId),
    );
    if (partner.length) {
      throw new Error(
        `ignoreImportLegs: leg ${m.legId} has another side in its action (${partner.map((l) => `${l.trade} ${l.quantity} ${l.currency}, leg ${l.legId}`).join("; ")}), which would count alone: name it too`,
      );
    }
    if (IGNORED.has(leg.trade)) {
      plan.notes.push(`ignoreImportLegs: leg ${m.legId} is ignored already: remove its line`);
      continue;
    }
    // The legs of one action go in one edit, so both sides of a transfer are ignored together or not at all
    const change: Change = {
      leg: "base",
      legId: leg.legId,
      field: "trade",
      summ: leg.trade,
      desired: leg.side === "incoming" ? "ignoreIn" : "ignoreOut",
    };
    const txids = TXID.test(txid) ? [txid.replace(/^0x/, "").toLowerCase()] : [];
    const same = ignore.find((e) => e.actionId === leg.actionId);
    if (same) {
      same.id = `${same.id}, ${leg.legId}`;
      same.changes.push(change);
      same.filed ||= isFiled(leg.timestamp);
      const all = [...new Set([...(same.txids ?? []), ...txids])];
      if (all.length) same.txids = all;
      continue;
    }
    ignore.push({
      id: `legs ${leg.legId}`,
      filed: isFiled(leg.timestamp),
      actionId: leg.actionId,
      // Apply checks again that no manual entry names it
      ...(txids.length ? { txids } : {}),
      changes: [change],
    });
  }
  if (ignore.length) {
    plan.ignore = ignore;
    if (input.scope)
      plan.notes.push(`scope: the legs in ignoreImportLegs (${ignore.length} entries) are ignored whatever the scope`);
  }

  // ---- Legs on a wrong token that no row takes (a fee, a send outside the run): put right with the rest, so all of
  // the token's legs keep one cost base (a scope leaves it for a full plan, below).
  // Legs a categorise entry puts right are done; legs no row takes that the plan already names (a made-up leg it
  // ignores), ignored or to be ignored, and legs Summ issues itself (a new id on every rebuild) need none
  const putRight = new Set(
    plan.categorise.flatMap((e) => e.changes.filter((c) => c.field === "currencyId").map((c) => c.legId)),
  );
  const currency: EditEntry[] = [];
  // A leg of the token the plan cannot put right (a held row's, one beside a manual entry, one a row takes with no
  // entry putting it right: a kept override, or two rows on it; one with no chain) would keep a cost-base pool of
  // its own
  const keptWrong: Leg[] = [];
  for (const leg of input.legs) {
    const wrong = misidentified(leg);
    if (putRight.has(leg.legId) || toIgnore.has(leg.legId) || IGNORED.has(leg.trade)) continue;
    if (managedSources.has(leg.source) || ["manual", "assumed-fee", SOFT_TRANSFER].includes(leg.importType)) continue;
    // A listed token with no chain may be the import's: not known, so the rest wait rather than move without it
    if (!wrong && leg.currencyId && MISIDENTIFIED[leg.currencyId] && !leg.blockchain) {
      keptWrong.push(leg);
      continue;
    }
    if (!wrong) continue;
    // Before the plan's other entries: a row's leg whose entry changes its type but not its token is still kept
    if (legClaims.has(leg.legId) || manualIn([leg.actionId]).length) {
      keptWrong.push(leg);
      continue;
    }
    if (planned.has(leg.legId)) continue;
    const change: Change = {
      leg: "base",
      legId: leg.legId,
      field: "currencyId",
      summ: leg.currencyId as string,
      desired: wrong.id,
    };
    const same = currency.find((e) => e.actionId === leg.actionId);
    if (same) {
      same.id = `${same.id}, ${leg.legId}`;
      same.changes.push(change);
      same.filed ||= isFiled(leg.timestamp);
      continue;
    }
    currency.push({
      id: `legs ${leg.legId}`,
      filed: isFiled(leg.timestamp),
      actionId: leg.actionId,
      changes: [change],
    });
  }
  // The token's legs move together or not at all
  if (keptWrong.length) {
    plan.categorise = plan.categorise
      .map((e) => ({ ...e, changes: e.changes.filter((c) => c.field !== "currencyId") }))
      .filter((e) => e.changes.length || e.ignore?.length);
    plan.notes.push(
      `a wrong token's legs wait: ${keptWrong.map((l) => `${l.quantity} ${l.currency} (leg ${l.legId})`).join(", ")} cannot be put right in this plan (a held row's, beside a manual entry, a row's with no entry putting it right, or one with no chain), and the token's legs move together or not at all`,
    );
  } else if (currency.length) plan.currency = currency;

  // A set price that plans nothing says why. A held row is listed under held
  const uploading = new Set(plan.upload.flatMap((u) => u.ids));
  for (const { id } of config.setPrices) {
    const row = runRows.get(id);
    if (!row) {
      if (!STABLE_ID.test(id) || inScope(id.slice(0, 24))) plan.notes.push(`setPrices: no row ${id} in the run`);
    } else if (uploading.has(id)) {
      if (!input.scope || scopeMatch(input.scope, row))
        plan.notes.push(`setPrices: row ${id} is uploaded first; the plan after the next pull sets its price`);
    } else if (!setPriceSeen.has(id) && !holdOf.has(id) && (!input.scope || scopeMatch(input.scope, row)))
      plan.notes.push(`setPrices: row ${id} has no one leg of its own in Summ, so its price is not set (see Report)`);
  }

  const heldIds = new Set(plan.held.map((h) => h.id));
  const noted = (row: Row) => !heldIds.has(row.id) && (!input.scope || scopeMatch(input.scope, row));
  const left: string[] = [];
  for (const [id, found] of collateral) {
    if (!noted(runRows.get(id) as Row)) continue;
    if (found === collateralLeft) {
      left.push(id);
      continue;
    }
    const note = (text: string) => plan.notes.push(`collateralWithdrawalCostBase: row ${id} ${text}`);
    if (uploading.has(id))
      note(
        typeof found === "string"
          ? `is uploaded first, and its deposits give it no price: ${found}`
          : "is uploaded first; the plan after the next pull sets its price",
      );
    else if (!collateralSeen.has(id)) note("has no one leg of its own in Summ, so its price is not set (see Report)");
    else if (typeof found === "string")
      note(`has no price edit planned, from its deposits or the run, and keeps the price it has in Summ: ${found}`);
  }
  if (left.length)
    plan.notes.push(
      `collateralWithdrawalCostBase: no price edit is planned for ${left.join(", ")}, from the deposits or the run: ${collateralLeft}`,
    );
  // Not set, the choice is made for the user, so the plan says so. A loan ended by its claim has its deposits' value
  // from the run already
  if (config.collateralWithdrawalCostBase === null && !input.collateralAsNonTaxable) {
    const back = rows.filter(
      (r) =>
        r.type === "collateral-withdrawal" &&
        roleOf(r.id) !== "loan-end-collateral" &&
        !setPrices.has(r.id) &&
        noted(r),
    );
    if (back.length)
      plan.notes.push(
        `collateralWithdrawalCostBase is not set in summ-sync.json, and a loan paid collateral back (${back.map((r) => r.id).join(", ")}). Unless it was given a price of its own, Summ takes the market value of the day it came back as its cost base, so its rise or fall while deposited is in no gain${input.collateralAsNonTaxable === undefined ? " (if Summ's own tax setting does not treat collateral as non-taxable, which this snapshot does not hold: pull again)" : ""}. "deposit-value" makes it what the collateral was worth when deposited, so that rise or fall is in the gain of its next sale; "market-value" changes nothing in the plan but this note. Ask an adviser which applies to you`,
      );
  }

  if (input.scope) narrow(plan, input.scope, rows, legsOf, eventOf);
  // A token's legs are put right together or not at all, and a scope leaves some out: only a full plan does it
  if (input.scope) {
    const moved = (e: EditEntry) => e.changes.some((c) => c.field === "currencyId");
    const scoped = (plan.currency?.length ?? 0) + plan.categorise.filter(moved).length;
    delete plan.currency;
    plan.categorise = plan.categorise
      .map((e) => ({ ...e, changes: e.changes.filter((c) => c.field !== "currencyId") }))
      .filter((e) => e.changes.length || e.ignore?.length);
    if (scoped) plan.notes.push(`scope: ${scoped} entries putting a wrong token right wait for a full plan`);
  }

  // An apply covers the filed years or the current ones, so a currency renamed in both has two names in between
  const deletedRows = new Map(plan.delete.map((d) => [d.id, d.filed]));
  const renameYears = new Map<string, { name: string; years: Set<boolean> }>();
  for (const { id, from, to } of renames) {
    const filed = deletedRows.get(id);
    if (filed === undefined) continue;
    const name = `${from} to ${to}`;
    const entry = renameYears.get(name.toUpperCase()) ?? { name, years: new Set() };
    entry.years.add(filed);
    renameYears.set(name.toUpperCase(), entry);
  }
  const split = [...renameYears.values()].filter(({ years }) => years.size > 1).map(({ name }) => name);
  if (split.length)
    plan.notes.push(
      `currency renamed in filed and current years (${split.join(", ")}): it takes two applies and their uploads: this plan for one, then pull and plan again for the other, the filed years' with --approve-filed. Until both are uploaded a holding is split between the two names, so read no figures in between`,
    );

  // After the scope: what this plan does is what it leaves behind
  const found = decisionsOf(plan, input.legs, rows, isFiled);
  const accepted = new Map(config.accept.map((a) => [a.key, a.reason]));
  const decisions = found.decisions.filter((d) => !accepted.has(d.key));
  const decided: Decided[] = [
    ...found.decisions
      .filter((d) => accepted.has(d.key))
      .map((d) => ({ what: `accepted ${d.key}: ${d.title}`, reason: accepted.get(d.key) as string })),
    ...config.deleteManualEntries.map((m) => ({
      what: `delete manual ${m.quantity} ${m.currency} (leg ${m.legId})`,
      reason: m.reason,
    })),
    ...config.hold.map((h) => ({ what: `hold ${h.id ?? h.txid}`, reason: h.reason })),
    ...config.ignoreImportLegs.map((m) => ({
      what: `ignore import leg ${m.quantity} ${m.currency} (leg ${m.legId})`,
      reason: m.reason,
    })),
    ...config.setPrices.map((s) => ({
      what: `price of ${s.id} set to ${s.price} (local currency)`,
      reason: s.reason,
    })),
  ];
  if (!input.scope)
    for (const a of config.accept)
      if (!found.decisions.some((d) => d.key === a.key))
        plan.notes.push(`accept: ${a.key} matches no decision: its event changed or has gone; remove its line`);
  if (decisions.length) plan.decisions = decisions;
  if (found.checks.length) plan.checks = found.checks;
  if (decided.length) plan.decided = decided;

  if (unmappedChains.size)
    plan.notes.push(`Blockchain not compared (no Summ id in src/summ-types.ts): ${[...unmappedChains].join(", ")}`);
  plan.counts = {
    rows: rows.length,
    supersededExtraRows: superseded.length,
    managedRows: managedRows.length,
    categorisedRows: rows.length - managedRows.length,
    managedLegs: input.legs.filter((l) => managedSources.has(l.source)).length,
    managedLegsOutOfScope: outOfScope,
    ...(helpersLeft ? { priceHelpersLeft: helpersLeft } : {}),
    matchedRows: matched.size,
    adoptedLegs: plan.adopted.length,
    deletes: plan.delete.length,
    edits: plan.edit.length,
    uploads: plan.upload.reduce((n, u) => n + u.ids.length, 0),
    categorise: plan.categorise.length,
    ...(plan.ignore ? { ignore: plan.ignore.length } : {}),
    ...(plan.currency ? { currency: plan.currency.length } : {}),
    reports: plan.report.length,
    held: plan.held.length,
    overridden: plan.overridden.length,
    ...(decisions.length ? { decisions: decisions.length } : {}),
    ...(input.scope ? { scopedRows: rows.filter((r) => scopeMatch(input.scope as string[], r)).length } : {}),
  };
  return { plan, adopted, overrides, rows };
}

const TXID = /^(0x)?[0-9a-fA-F]{64}$/;

/**
 * Whether a scope entry (plan --only) matches a row: one with that ID, one naming that txid, or else one whose CSV
 * line holds the text (e.g. `ThorSavers.` or a wallet address). Legs with no row match by their ID in Summ, a
 * txid their description names, or the text in it.
 */
export function scopeMatch(entries: string[], row: Row | null, summId = "", legs: Leg[] = []): boolean {
  return entries.some((e) =>
    row
      ? row.id === e || (TXID.test(e) ? row.txids.includes(normaliseTxid(e)) : row.line.includes(e))
      : summId === e ||
        (TXID.test(e) ? txidsOf(legs).includes(normaliseTxid(e)) : legs.some((l) => l.description.includes(e))),
  );
}

/** One scope entry per line of a scope file; blank lines are left out, and a comment: `#` at the start or after a space. */
export function parseScope(text: string): string[] {
  const entries = [
    ...new Set(
      text
        .split(/\r?\n/)
        .map((l) => l.replace(/(^|\s)#.*$/, "").trim())
        .filter((l) => l !== ""),
    ),
  ];
  const zero = entries.find((e) => /^(0x)?0{64}$/.test(e));
  if (zero) throw new Error(`scope: ${zero} is a placeholder txid, which links no rows`);
  return entries;
}

/**
 * A scoped plan (plan --only): only what concerns the rows the scope matches, and legs with no row that it matches or
 * that name a txid of a row in scope (the same tx). Everything else is left for another plan, so a decision on a row
 * outside the scope (an override set to no that depends on other changes of the full plan) is not carried early. Legs
 * that also name the tx of a row outside the scope that the full plan uploads are not deleted, and the rows of the
 * scope and legs naming that tx, or any other tx of theirs, wait with them: a scoped apply leaves such a tx as it is
 * rather than dropping or doubling a side of it.
 */
function narrow(
  plan: Plan,
  entries: string[],
  rows: Row[],
  legsOf: (legIds: string[]) => Leg[],
  eventOf: Map<string, Row[]>,
): void {
  const matched = new Set(rows.filter((r) => scopeMatch(entries, r)).map((r) => r.id));
  const real = (t: string) => !/^0+$/.test(t);
  const txids = new Set(rows.filter((r) => matched.has(r.id)).flatMap((r) => r.txids.filter(real)));
  const uploads = new Set(plan.upload.flatMap((u) => u.ids));
  const outside = new Map<string, Set<string>>();
  for (const r of rows.filter((r) => !matched.has(r.id) && uploads.has(r.id)))
    for (const t of r.txids.filter(real)) outside.set(t, (outside.get(t) ?? new Set()).add(r.id));
  /** Legs with no row in scope; with `deleting`, those that also name the tx of a row outside it are left. */
  const legsIn = (summId: string, legIds: string[], deleting: boolean) => {
    if (entries.includes(summId)) return true;
    const legs = legsOf(legIds);
    const named = txidsOf(legs).filter(real);
    if (!scopeMatch(entries, null, "", legs) && !named.some((t) => txids.has(t))) return false;
    const others = [...new Set(named.flatMap((t) => [...(outside.get(t) ?? [])]))];
    if (!deleting || !others.length) return true;
    left.push({ summId, legs, txids: named.filter((t) => txids.has(t)) });
    plan.notes.push(
      `scope: legs ${summId} are not deleted: they also name the tx of ${others.join(", ")}, outside the scope (add it to the scope)`,
    );
    return false;
  };
  const left: { summId: string; legs: Leg[]; txids: string[] }[] = [];
  // A manual entry the config names is always in the plan: the rows it held no longer wait for it
  plan.delete = plan.delete.filter((d) => d.id !== null || d.manual || legsIn(d.summId, d.legIds, true));
  // The rows of the scope naming a tx whose legs are left, and other legs with no row naming it, wait with them, and
  // so does every other tx of theirs, until no more join
  const leftTx = new Set(left.flatMap((l) => l.txids));
  const waitRows = new Set<string>();
  const waitLegs = new Map<string, { summId: string; legs: Leg[] }>();
  for (let grew = true; grew;) {
    grew = false;
    const join = (named: string[]) => {
      for (const t of named.filter(real)) leftTx.add(t);
      grew = true;
    };
    for (const r of rows.filter((r) => matched.has(r.id) && !waitRows.has(r.id)))
      if (r.txids.some((t) => leftTx.has(t))) {
        waitRows.add(r.id);
        join(r.txids);
      }
    for (const d of plan.delete.filter(
      (d) => d.id === null && !d.manual && !waitLegs.has(d.summId) && !entries.includes(d.summId),
    )) {
      const legs = legsOf(d.legIds);
      const named = txidsOf(legs);
      if (named.some((t) => leftTx.has(t))) {
        waitLegs.set(d.summId, { summId: d.summId, legs });
        join(named);
      }
    }
  }
  const waiting = [...waitRows, ...waitLegs.keys()];
  if (waiting.length) plan.notes.push(`scope: ${waiting.join(", ")} wait with the legs of their tx left above`);
  for (const d of plan.delete.filter((d) => d.manual))
    plan.notes.push(`scope: manual entry ${d.summId} is deleted as the config names it, whatever the scope`);
  // Legs an entry names by their ID in Summ are deleted all the same: said, as their tx's rows may not be uploaded
  for (const d of plan.delete.filter((d) => d.id === null && entries.includes(d.summId))) {
    const named = txidsOf(legsOf(d.legIds)).filter(real);
    const others = [...new Set(named.flatMap((t) => [...(outside.get(t) ?? [])]))];
    if (named.some((t) => leftTx.has(t)) || others.length)
      plan.notes.push(
        named.some((t) => leftTx.has(t))
          ? `scope: legs ${d.summId} are deleted as named, though their tx waits`
          : `scope: legs ${d.summId} are deleted as named, though ${others.join(", ")} of their tx, outside the scope, are not uploaded by this plan`,
      );
  }
  const ids = new Set([...matched].filter((id) => !waitRows.has(id)));
  plan.delete = plan.delete.filter((d) => d.manual || (d.id !== null ? ids.has(d.id) : !waitLegs.has(d.summId)));
  plan.adopted = plan.adopted.filter((a) => ids.has(a.id));
  plan.superseded = plan.superseded.filter((s) => ids.has(s.run));
  plan.edit = plan.edit.filter((e) => ids.has(e.id));
  for (const u of plan.upload) u.ids = u.ids.filter((id) => ids.has(id));
  plan.upload = plan.upload.filter((u) => u.ids.length);
  // Apply categorises once Summ holds the uploads it pairs with: a categorise whose event has an upload this plan
  // does not carry waits for the plan that uploads it
  const carried = new Set(plan.upload.flatMap((u) => u.ids));
  plan.categorise = plan.categorise.filter((e) => {
    if (!ids.has(e.id)) return false;
    const waits = (eventOf.get(e.id) ?? []).filter((r) => uploads.has(r.id) && !carried.has(r.id));
    if (waits.length)
      plan.notes.push(
        `scope: categorise of ${e.id} waits for the upload of ${waits.map((r) => r.id).join(", ")}, not in this plan`,
      );
    return !waits.length;
  });
  // A report without a row (an old ID fitting several rows) is kept when it names a row of the scope
  plan.report = plan.report.filter((r) =>
    r.id !== undefined
      ? ids.has(r.id)
      : [...ids].some((id) => r.detail.includes(id)) ||
        (r.kind === "import-copy" && !!r.txids?.some((t) => txids.has(t))) ||
        // An event two imports hold is the imports' matter, not a row's: every plan says so
        r.kind === "exchange-copy",
  );
  plan.held = plan.held.filter((h) =>
    h.id !== null
      ? ids.has(h.id)
      : legsIn(h.summId as string, h.kind === "hold" || h.kind === "unmapped" ? (h.legIds ?? []) : [], false),
  );
  plan.overridden = plan.overridden.filter((o) => ids.has(o.override.id));
  const legEntries = [
    ...[...plan.delete, ...plan.held]
      .filter((d) => d.id === null)
      .map((d) => ({ summId: d.summId as string, legs: legsOf(d.legIds ?? []) })),
    ...left,
    ...waitLegs.values(),
  ];
  for (const e of entries)
    if (!rows.some((r) => scopeMatch([e], r)) && !legEntries.some((l) => scopeMatch([e], null, l.summId, l.legs)))
      plan.notes.push(`scope: ${e} matches nothing in the run or Summ's legs with no row`);
}
