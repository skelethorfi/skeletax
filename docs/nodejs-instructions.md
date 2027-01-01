# Run using NodeJS

## Prerequisites

- Git
- Node 24 (the version in [.nvmrc](../.nvmrc); with nvm: `nvm install` then `nvm use`)

## Steps

### 1. Clone the repo

`git clone git@github.com:skelethorfi/skeletax.git`

### 2. Install the node packages

`npm ci --ignore-scripts`

This installs exactly the versions in `package-lock.json`, without running any package's
install scripts.

### 3. Configure your wallets

Copy [wallets-config.toml](../wallets-config.toml) to a folder outside the repo, e.g.
`../my-tax/wallets-config.toml`, and edit the copy. That keeps your wallets out of the
repo.

Add your wallet addresses, they can be given names using the `name` property.
Which is helpful to identify the wallets when looking at the generated CSV filenames.

Set `fromDate`, `toDate`, and `frequency` ("monthly", "yearly", "none") for how to split up the CSV files.
Set `timezone` (e.g. "Europe/London") so the periods follow your tax year in local time; the default is UTC ([periods](specs/periods.md)).

Every row gets a USD reference price from Midgard where one exists, including the LP and savers position tokens
Summ cannot price (`referencePrices = "all"`, the default). While a coin's pool is frozen (its chain halted), the price
is the coin's market price at that time from DefiLlama, which is sent only the coin and the time. The first run fetches those prices, at one request a
second, and later runs read them from the store. Set `referencePrices = "swaps"` to keep the rows as before October
2026 (only swaps, liquid bonds of bRUNE and TCY distributions carry one, and no price is fetched), e.g. to replay an earlier run
with `--offline`. See [reference prices](specs/prices.md).

If you bond RUNE to a node, `accruedBondRewards` chooses when the rewards THORChain adds to the bond are income:
when an unbond pays them out, or at each churn ([bond](specs/bond.md)). Unset, they stay part of the withdrawal.
`"income-at-each-churn"` needs a run at least once a month while bonded, as THORNode keeps only about 50 days of blocks.

The `blockchain` property for each wallet names its CSV files, e.g. "THOR", "BTC", "ETH". It is written
in upper case, letters and digits only (`bnb-chain` names files `BNBCHAIN`). It also decides which folder they go in:
`csv/upload/thorchain/` for THOR, `csv/upload/maya/` for MAYA, `csv/wallets/` for any other chain. A `thor1` address
is on `THOR` and a `maya1` address on `MAYA`, and only those: the run stops on a config that says otherwise.
Write `thor1` and `maya1` addresses in lower case: the run stops on any other spelling.
summ-sync reads the chain from the file names to tell the chains you upload from the ones Summ imports.

The config is checked before anything is fetched, and a mistake (a misspelled `frequency`, a date not on the
calendar, two wallets with one address) stops the run with a message naming it ([periods](specs/periods.md)).

### 4. Run the export

`node src/full-export.ts ../my-tax/wallets-config.toml`

This gets all the transactions for the wallets and writes the CSV files to
`output/{current_datetime}/csv` next to your config (relative `outputPath` and
`storePath` values are relative to the config file's folder): the files to
upload in `csv/upload/thorchain/` and `csv/upload/maya/`, one folder per Summ
account, and every row of your other wallets (BTC, ETH, ...) in `csv/wallets/`,
to categorise Summ's own import of them ([periods](specs/periods.md#files)).

See [Using the CSVs in Summ](summ.md) for importing them into Summ (Crypto Tax Calculator).

### API endpoints

The default endpoints are in `src/config/apiUrls.ts`. To use others, set these
environment variables before running:

- `THORNODE_API_URL`
- `THORNODE_API_ARCHIVE_URL` (THORChain v1: tx statuses up to its last block, 2024-09-04)
- `MIDGARD_API_URL`
- `DEFILLAMA_API_URL` (a coin's market price while its pool is frozen)

### What a run writes

Each run writes a folder under `outputPath` named by its start time, holding `csv/`,
`snapshots.json`, `run.json` (the timezone of its periods, which summ-sync checks),
`summary.md` (how it ran, counts, and every warning it printed;
`docs/specs/run-summary.md`) and, when there are any, `unsupported/` and `failures/`. Actions the
exporter can't map yet are saved in `unsupported/`, one file per action, named like its
store record: `<type>/<type>.<txid>[.<contract type>].json` (another protocol's under its
own folder, e.g. `maya/`). So the folder lists exactly what that run could not map.
`unsupportedActionsPath` is no longer used; a config that sets it gets a warning.

If a source fails for a wallet (an API down or rate limiting after its retries, a record
missing in `--offline`), that wallet is skipped and the others are exported. The skipped
wallet gets no rows and no CSV file; `summary.md` names it under Not fetched with the
error, the run writes `not-fetched.json` (summ-sync refuses such a run, and `--replay` of it
is refused) and exits 1. Run it again once the source answers (with `--offline`: without it,
to fetch what the store lacks).

### Re-running from the cache

Downloaded data is kept in the store (`store/` next to your config, or the config's
`storePath`), one file per action or tx, and a
record that comes back different later is kept as a new copy next to the old one
(`docs/specs/snapshots.md`). Each run picks the right copy of each record, e.g. a
finalised one over a pending one, and the earlier full copy over one THORNode has
since pruned. It lists what it used in `snapshots.json` in its output folder.

- Default: download each wallet's history again (new activity, changed actions),
  anything still pending, and anything not stored yet. Changed records are kept as
  new copies, and the run lists what changed.
- `--offline`: no network requests. Anything not stored is an error.
- `--refetch-stuck`: also download again the tx statuses and Viewblock inbounds
  still pending past `pendingStuckDays`, which a default run stops asking for,
  e.g. when a source has since started to serve them. One that fails keeps its
  stored copy.
- `--refetch-all`: download every action and tx again, e.g. before filing a year,
  to see what the sources have revised or pruned since.
- `--replay <run folder>`: use exactly the records that an earlier run used, e.g.
  the run you filed.

`node src/full-export.ts --help` lists the options. An unknown option (e.g. a typo
like `--ofline`) stops the run before it reads anything, so a mistyped `--offline`
never fetches. A config, replay folder, store or network error (a fetch that still
fails after its retries) is printed as one line and the command exits 1; a full
stack trace means a bug, worth reporting.

`node src/full-export.ts --replay ../my-tax/tax2026/2026-10-03_15-33-50 ../my-tax/wallets-config.toml`

To see what changed between two runs, e.g. a replay on new code against the run it
replays, compare their folders. Each differing row is shown with the source records
that explain it, or `no record change` when the code or config made it differ; the
command exits 1 when any CSV file's rows differ (`docs/specs/run-diff.md`):

`npm run diff -- ../my-tax/tax2026/2026-10-03_15-33-50 ../my-tax/tax2026/2026-10-04_09-12-05`

A cache from before the store (`cache/` with one file per wallet or tx) is not read
by a run; while the store is empty, a run warns and prints the import command. Import
it into the store first; for several old caches, oldest first:

`npm run store -- import ../my-tax/store ../my-tax/tax2025/cache ../my-tax/cache`
