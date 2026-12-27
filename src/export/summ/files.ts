import { assignRowIds, type SummRow, SummRowType } from "./csv/index.ts";
import type { ProtocolId } from "../../domain/Protocol.ts";
import type { IWallet } from "../../config/IWallet.ts";
import { type DateRange, nextDay, startOfDay } from "../../utils/DateRange.ts";
import { addressKey } from "../../utils/Address.ts";

export interface CsvFile {
  // The path under csv/
  name: string;
  rows: SummRow[];
}

// The Summ account a native chain's wallet files are uploaded into: the chain decides it, whichever protocol a row is of
const NATIVE_ACCOUNTS: Record<string, ProtocolId> = { THOR: "thorchain", MAYA: "maya" };

// Rows no import of an L1 chain can hold (no tx of that chain of their own): an L1 wallet's rows of these types are
// uploaded into the protocol's account. The same list as summ-sync's PROTOCOL_TYPES (docs/specs/summ-sync.md), which
// also has the price helpers of older runs
export const UPLOAD_TYPES: ReadonlySet<string> = new Set([
  SummRowType.ReceiveLpToken,
  SummRowType.ReturnLpToken,
  SummRowType.Fee,
  SummRowType.Lost,
]);

// Rows of types that do move on an L1 chain, but not here: a loan ended by its TCY claim (docs/specs/loans.md). Their
// role, which is in the row ID, tells them from an open loan's. The same list as summ-sync's PROTOCOL_ROLES
export const UPLOAD_ROLES: ReadonlySet<string> = new Set([
  "loan-end-collateral",
  "loan-end-repayment",
  "loan-end-trade",
]);

// Which rows go in which CSV file, and how many rows the wallet files hold. Pure: the shell writes the
// files (an empty file is not written) and logs the warnings. Layout (docs/specs/periods.md):
//   all.csv                       every row
//   all-<from>_<to>.csv           every row in the period
//   upload/<protocol>/<from>_<to>_<chain>_<last 5 of address>_<wallet name>.csv
//                                 the period's rows of one THOR (protocol thorchain) or MAYA (maya) wallet
//   upload/<protocol>/<from>_<to>_<chain>_<protocol>_<last 5>_<wallet name>.csv
//                                 the period's rows of one L1 wallet that no import of its chain holds, of one
//                                 protocol, without the L1 gas: Summ's import of the request tx holds that
//   wallets/<from>_<to>_<chain>_<last 5>_<wallet name>.csv
//                                 every row of the period of one L1 wallet, for categorising Summ's import of it
//   <from>_<to>_<address>.csv     the rows of a wallet not in the config (a warning)
// exported counts the rows in the wallet files, each once; outside, the rows in no period (so in all.csv only).
// A period's days are calendar days in timeZone (docs/specs/periods.md). Throws when a row in a period lands
// in no wallet file.
export function csvFiles(
  allRows: SummRow[],
  ranges: DateRange[],
  wallets: IWallet[],
  timeZone: string = "UTC",
): { files: CsvFile[]; exported: number; outside: number; warnings: string[] } {
  const rows = assignRowIds(allRows);
  const warnings: string[] = [];
  const files: CsvFile[] = [{ name: "all.csv", rows }];
  const addresses = getUniqueWallets(rows, warnings);
  let expectedExportCount = 0;
  let count = 0;

  for (const range of ranges) {
    const rangeRows = rows.filter((row) => isInRange(row.timestamp, range, timeZone));
    expectedExportCount += rangeRows.length;
    files.push({ name: `all-${range.from}_${range.to}.csv`, rows: rangeRows });

    for (const address of addresses) {
      const walletRows = rangeRows.filter((row) => walletKey(row) === address);

      if (walletRows.length === 0) {
        continue;
      }

      files.push(...walletFiles(address, walletRows, range, wallets, warnings));
      count += walletRows.length;
    }
  }

  if (count !== expectedExportCount) {
    throw new Error(`failed to export all txs. expected ${expectedExportCount}, exported ${count}`);
  }

  const outside = rows.filter((row) => !ranges.some((range) => isInRange(row.timestamp, range, timeZone))).length;

  return { files, exported: count, outside, warnings };
}

// What to upload where, for the run's summary (docs/specs/run-summary.md): each upload folder's account, and that
// an L1 wallet's file already has its upload rows in upload/, so they are not added again by hand
export function uploadNotes(names: string[]): string[] {
  const accounts: [ProtocolId, string][] = [
    ["thorchain", "THORChain"],
    ["maya", "Maya (mayachain)"],
  ];
  const notes = accounts.flatMap(([protocol, account]) => {
    const count = names.filter((name) => name.startsWith(`upload/${protocol}/`)).length;
    return count ? [`Upload every file in csv/upload/${protocol}/ (${count}) into Summ's ${account} account`] : [];
  });
  const l1 = names.filter((name) => name.startsWith("wallets/")).length;
  return l1
    ? [
        ...notes,
        `csv/wallets/ (${l1}): every row of each L1 wallet, to categorise Summ's own import of it; not uploaded. ` +
          "Its LP token, fee, lost and ended loan rows are already in csv/upload/",
      ]
    : notes;
}

// One wallet's files of one period: a native wallet's one upload file; an L1 wallet's file of every row, and an upload
// file per protocol of its rows no import of the chain holds
function walletFiles(
  address: string,
  rows: SummRow[],
  range: DateRange,
  wallets: IWallet[],
  warnings: string[],
): CsvFile[] {
  const wallet = wallets.find((item) => item.address.toLowerCase() === address.toLowerCase());

  if (!wallet) {
    warnings.push(`wallet not found in config: ${address}`);
    return [{ name: `${range.from}_${range.to}_${address}.csv`, rows }];
  }

  const chain = wallet.blockchain.toUpperCase();
  const name = (protocol?: ProtocolId) =>
    [range.from, range.to, wallet.blockchain, ...(protocol ? [protocol] : []), wallet.address.slice(-5), wallet.name]
      .join("_")
      .concat(".csv");
  const native = NATIVE_ACCOUNTS[chain];

  if (native) {
    return [{ name: `upload/${native}/${name()}`, rows }];
  }

  const uploads = new Map<ProtocolId, SummRow[]>();

  for (const row of rows.filter((row) => UPLOAD_TYPES.has(row.type) || UPLOAD_ROLES.has(row.trace?.role ?? ""))) {
    const protocol = row.trace?.protocol;

    if (!protocol) {
      throw new Error(`${row.id}: an L1 ${row.type} row has no protocol`);
    }

    uploads.set(protocol, [...(uploads.get(protocol) ?? []), withoutL1Gas(row)]);
  }

  return [
    { name: `wallets/${name()}`, rows },
    ...[...uploads].map(([protocol, rows]) => ({ name: `upload/${protocol}/${name(protocol)}`, rows })),
  ];
}

// An L1 row's fee is the gas of the wallet's request tx, which Summ's import of the chain holds: the upload copy is
// without it, so it counts once (docs/specs/summ-sync.md, Two kinds of rows)
function withoutL1Gas(row: SummRow): SummRow {
  if (!row.feeAmount) {
    return row;
  }

  if (["RUNE", "CACAO"].includes(row.feeCurrency ?? "")) {
    throw new Error(`${row.id}: an L1 ${row.type} row pays its fee in ${row.feeCurrency}, not in its chain's coin`);
  }

  const { feeAmount: _amount, feeCurrency: _currency, ...rest } = row;
  return rest;
}

// A period runs from midnight at the start of its first day to midnight at the end of its last day, in timeZone
export function isInRange(time: Date, range: DateRange, timeZone: string = "UTC"): boolean {
  const from = startOfDay(range.from, timeZone);
  const to = startOfDay(nextDay(range.to), timeZone);
  return time.getTime() >= from && time.getTime() < to;
}

function getUniqueWallets(rows: SummRow[], warnings: string[]): Set<string> {
  return new Set(
    rows.map((row) => {
      if (!row.wallet) {
        warnings.push(
          `missing wallet: ${row.timestamp.toISOString()} ${row.type} ${row.baseAmount} ${row.baseCurrency}`,
        );
        return "MISSING-ADDRESS";
      }

      return walletKey(row)!;
    }),
  );
}

// One wallet's rows under one key: Midgard spells an EVM address lowercase on some chains and as the memo gave it
// on others, and both spellings would otherwise get the same file name, the second file replacing the first
function walletKey(row: SummRow): string | undefined {
  return row.wallet && addressKey(row.wallet);
}
