# skeletax

Formerly called "thorchain-cryptotax".

Exports the activity of your THORChain and Maya Protocol wallets as CSV files
for [Summ](https://cryptotaxcalculator.io/?via=glaj5hf5) (formerly Crypto Tax
Calculator), in its advanced CSV format.

It maps source data (Midgard, THORNode, Viewblock, EVM receipts) to rows: what each wallet
sent, received, deposited and withdrew, and the fee it paid. It does not
price rows or compute gains: Summ does. Where a treatment is a tax choice
(e.g. the Maya liquidity auction), the config makes it, and each spec says
which values are observed on-chain and which are assumed.

## What's supported

- **THORChain swaps** (including streaming swaps with an unfilled part
  returned) and **refunds**: [fees.md](docs/specs/fees.md)
- **Swaps paid out through an aggregator** on Ethereum, Avalanche, BSC or Base
  (RUNE to ETH to a token): the row names the token that reached the wallet, at
  the value of what was sent ([activity.md](docs/specs/activity.md#aggregator-payouts)).
- **Liquidity** (add and withdraw): [liquidity.md](docs/specs/liquidity.md)
- **Savers**: [savers.md](docs/specs/savers.md)
- **Lending** (loan open and repayment): [loans.md](docs/specs/loans.md)
- **Sends and receives**, including income from configured senders and sends
  from before April 2022 via Viewblock: [sends.md](docs/specs/sends.md)
- **Bond and unbond**, with the rewards as income when unbonded or at each churn if you choose:
  [bond.md](docs/specs/bond.md). With rewards at each churn, the run reads your bond from THORNode,
  which keeps only about 50 days of blocks: run it at least once a month while bonded. Changes it can
  no longer read, or can't explain, are listed to enter by hand.
- **The end of savers and lending (2025)**: the TCY claimed for savers
  positions, loan collateral and held synths: [thorfi-collapse.md](docs/specs/thorfi-collapse.md)
- **RUNEPool, TCY** (claim, stake, unstake, distributions),
  **THORNames**, and **switches** (BEP2 RUNE upgrade, KUJI):
  [activity.md](docs/specs/activity.md)
- **Trade account deposits and withdrawals**: [trade.md](docs/specs/trade.md)
- **How every asset is named**, synths, trade and secured assets included:
  [assets.md](docs/specs/assets.md)
- **Fees**: which fee goes on which row: [fees.md](docs/specs/fees.md)
- **Failed deposits and sends**: the native fee they paid, on THORChain from
  block 11,637,012 ([failed.md](docs/specs/failed.md), [sends.md](docs/specs/sends.md))
- **Maya Protocol** (swaps, liquidity, refunds, sends, CACAO paid to MAYA holders), including the
  [2023 liquidity auction](docs/specs/maya.md#liquidity-auction-2023):
  [maya.md](docs/specs/maya.md)
- **Rujira**: staking (bond), FIN market swaps, merge deposit and withdraw:
  [rujira.md](docs/specs/rujira.md)
- **Periods and row IDs**: CSVs per wallet and period, in your time zone, the
  ones to upload in `csv/upload/<account>/`, with stable row IDs:
  [periods.md](docs/specs/periods.md)
- **Actions that are not final** (pending, stuck refunds):
  [pending.md](docs/specs/pending.md)
- **Run summaries**, with a balance check of THORChain and Maya wallets
  against their bank balance, and comparing two runs:
  [run-summary.md](docs/specs/run-summary.md), [run-diff.md](docs/specs/run-diff.md)
- **Snapshots and offline replay**: every downloaded record is stored, so a
  run can be replayed without network access:
  [snapshots.md](docs/specs/snapshots.md)
- **Summ sync** (experimental): plans and applies the changes that make Summ
  match a run, through Summ's MCP server:
  [summ-sync.md](docs/specs/summ-sync.md),
  [packages/summ-sync](packages/summ-sync/README.md)

## Not supported yet

- A failed deposit that THORNode turned away before its message ran: no row,
  a warning to check whether it paid the fee ([failed.md](docs/specs/failed.md)).
- Bond rewards paid out to a wallet at each churn (`BONDYIELD`, and an
  operator's fee); slash refunds; `REBOND`; a `LEAVE` that pays out a bond; an
  operator's unbond of another provider's bond, which is put in the operator's
  wallet though the provider is paid (with only the provider's wallet in the
  config, the run doesn't see it). An unbond the run can't split into bond and
  rewards stays one withdrawal, with a warning when `accruedBondRewards` is set
  ([bond.md](docs/specs/bond.md)).
- Maya bonding. CACAO paid to MAYA holders for a wallet whose first MAYA came
  with no Midgard action, e.g. at genesis ([maya.md](docs/specs/maya.md)).
- Secured asset deposits and withdrawals ([trade.md](docs/specs/trade.md)).
- Native THORChain txs that did nothing but pay their fee, after the
  2024-09-04 fork, and some pending adds that are withdrawn
  ([sends.md](docs/specs/sends.md), [fees.md](docs/specs/fees.md)).
- A THORName as a loan's destination (the loan open fails; a repayment exports
  no collateral, with a warning), and the unfilled part of a swap returned to a
  refund address other than the sender (a warning to record it by hand):
  [loans.md](docs/specs/loans.md), [activity.md](docs/specs/activity.md).
- Fees paid on Maya inbound transactions.
- Rujira unbonding, staking revenue claims, FIN orders, BOW, GHOST and other
  Rujira contracts. Levana perps are discontinued: enter positions by hand
  ([rujira.md](docs/specs/rujira.md#levana)).
- A synth savers position and a held synth of one asset share one TCY claim:
  the held synth stays. Synths without a claim entry of their own, sent away
  before the claim or received after it, stay held
  ([thorfi-collapse.md](docs/specs/thorfi-collapse.md)).
- Swaps sent in through an aggregator (a token swapped on a DEX, then into
  THORChain): THORChain only sees the pool asset arrive, so the row names that
  asset, not the token the wallet spent. Enter these by hand. Same for any
  aggregator swap on Maya.

Otherwise a run never drops what it can't map: each such action is saved under
`unsupported/` (or `failures/`) in the run's output folder and listed in its
`summary.md`.

## Run it

You don't have to run the commands yourself. You can ask a coding agent (e.g.
[Claude Code](https://claude.com/claude-code)) to clone this repo, set up a
config with your wallets, run the export and explain the output. Keep the
config and the output in a private folder outside the clone, so your wallets
never end up in the repo.

By hand:

1. Install Node at the version in [`.nvmrc`](.nvmrc) (`nvm install && nvm use`).
2. `npm ci --ignore-scripts`
3. Copy [`wallets-config.toml`](wallets-config.toml) to a folder outside the
   repo, e.g. `../my-tax/wallets-config.toml`, and add your wallets and dates.
4. `node src/full-export.ts ../my-tax/wallets-config.toml`

Output, cache and summary are written next to the config. Add `--offline` to
re-run from the cache without network access. Details:
[docs/nodejs-instructions.md](docs/nodejs-instructions.md).

## More

- [Using the CSVs in Summ](docs/summ.md): the two workflows (by hand, or with
  summ-sync), import, categorising other chains' transactions, missing prices
- [Contributing and support](docs/contributing.md): adding a transaction type,
  reporting issues, donations, references
- [Specs](docs/specs/README.md): the behaviour of every supported action
