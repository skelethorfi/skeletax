# Using the CSVs in Summ

Summ (formerly Crypto Tax Calculator) imports the exporter's CSV files. Summ
prices the rows and computes the gains; the CSVs give the transactions.

## Two ways to work with Summ

**1. By hand** (the usual way):

1. Make a config for the year (a copy of [`wallets-config.toml`](../wallets-config.toml)
   with the year's dates and your wallets).
2. Run the export (`node src/full-export.ts <config>`, see the
   [NodeJS instructions](nodejs-instructions.md)).
3. Upload the files in the run's `csv/upload/thorchain/` and
   `csv/upload/maya/` folders ([Import](#import)).
4. Categorise the related transactions of your other chains (BTC, ETH, ...) by
   hand ([Categorising transactions](#categorising-transactions)), add the
   [missing market prices](#missing-market-prices), and choose how to price the
   [collateral of a repaid loan](#collateral-of-a-repaid-loan).
5. Enter by hand what the run's `summary.md` lists under Enter by hand, and
   check its warnings, balance check, and unsupported and failed actions
   ([run summary](specs/run-summary.md)).
6. Recalculate in Summ before you read gains or reports. Summ may pause its
   automatic calculation after uploads and edits, and until it runs, the
   figures are the old ones.

**2. With summ-sync (experimental).** Syncing with Summ is new: review every
plan, and expect changes. [`packages/summ-sync`](../packages/summ-sync/README.md)
compares a run with what Summ holds, through Summ's MCP server, and makes the
changes for you: it deletes and edits the rows Summ holds, writes upload files
with only the rows Summ lacks, and categorises the other chains' transactions.
The steps of a year's sync are in its README; the design is
[specs/summ-sync.md](specs/summ-sync.md).

## Import

The run's `csv/upload/` folder holds every file to upload, one folder per
Summ account ([periods.md](specs/periods.md#files)):

- `csv/upload/thorchain/`: into your THORChain account.
- `csv/upload/maya/`: into your Maya account (integration `mayachain`).

For each folder:

1. Log in to Summ and go to **Integrations**.
2. Click **Add integrations**, search for **THORChain** (or **Maya**) and click it.
3. Click **Upload** and select every file in the folder.
4. Click **Import THORChain CSV** (or Maya).
5. Once you have also categorised the related transactions, recalculate
   before you read gains or reports (see the steps by hand above).

This imports every transaction of your THORChain and Maya wallets: sends and
receives, swaps, liquidity, savers and lending. It also imports, for your
other wallets (BTC, ETH, ...), the rows Summ's import of their chain cannot
hold: the LP and savers tokens received and returned, what a refund kept, and
the collateral of a loan ended by its TCY claim. Those files are named with the protocol after the
chain (`…_BTC_thorchain_…`). They have no fee: the gas of the wallet's own
transaction is in Summ's import of that chain.

Don't upload `csv/wallets/` (below) or the `all*.csv` files. The one
exception: a chain Summ does not import for you. Then upload that wallet's
`csv/wallets/` file into its own account instead of its files in
`csv/upload/`, never both.

A refund still pending past `pendingStuckDays` (default 30) is written as `lost`. When a later run finds it paid,
that row is gone: delete it in Summ by hand (summ-sync does this for you).

### Periods uploaded before the folders

Runs before December 2026 put each wallet's file in `csv/` and the
instructions were to upload only the THORChain and Maya files, so the LP
tokens and kept refunds of your other wallets never reached
Summ. To add them for an earlier period, export that period again and
upload only the files with a protocol after the chain
(`csv/upload/*/…_<CHAIN>_thorchain_…` and `…_<CHAIN>_maya_…`). Their
THORChain and Maya wallet files are already in Summ: upload those again only
if a row changed.

## Categorising transactions

THORChain is cross-chain, so most transactions span more than one blockchain,
and a THORChain wallet's file may hold only one side of an action. Adding RUNE
to a pool can come with a BTC add to the same pool from a BTC wallet; a swap
from BTC to ETH may not appear in any THORChain wallet at all.

Summ imports those other chains (BTC, ETH, ...) itself once you add their
wallet addresses under **Integrations**. Its imports don't know about
THORChain, so you categorise their transactions. The exporter writes a file
of every row of each of your other wallets in `csv/wallets/`, and `all.csv`,
with a description on each transaction, e.g. `1/2 - Swap 1 BTC to 20 ETH; tx12345`: use them to find
what each transaction was. A `wallets/` file also lists the rows you uploaded
from `csv/upload/` (LP tokens, kept refunds, ended loans): they are already
in Summ, so don't add them by hand.

Swaps are categorised in Summ as **Cross Chain Sell** (from your wallet to
THORChain) and **Cross Chain Buy** (from THORChain into your wallet). The CSV
files list them as `bridge-trade-out` and `bridge-trade-in`. Other actions are
categorised the same way, e.g. **Add Liquidity** and **Remove Liquidity**.

### Collateral of a repaid loan

A repaid THORChain loan pays the collateral back to your BTC or ETH wallet. Summ
imports that wallet itself, so once you categorise the receive as **Collateral
Withdrawal** it has the market price of the day it came back. Unless Summ's tax
settings treat collateral as non-taxable, the **Collateral Deposit** was a
disposal at the value of its own day. The rise or fall between the two days is
then in no gain.

To count it when you next sell the coin, set the withdrawal's price in Summ
to the value of its deposits:

    price per unit = total value of the deposits ÷ amount paid back

- Take each deposit's value as the amount sent (the `collateral-deposit` row
  in the wallet's file in `csv/wallets/`, without the network fee) × its price
  in Summ. It is in your account's currency, at the rate of its day.
- Count every deposit of the same coin from that wallet since collateral last
  came back: a wallet has one loan per collateral coin, and a further deposit
  adds to it.

For example, with made-up round numbers, 1 BTC worth $50,000 is deposited, and
0.99 BTC comes back when a BTC is worth $80,000 and is sold at that price:

| Price of the withdrawal                  | Cost base | Sold for | Gain    |
| ---------------------------------------- | --------- | -------- | ------- |
| Summ's market price, $80,000             | $79,200   | $79,200  | $0      |
| $50,000 ÷ 0.99 = $50,505.05 (by deposit) | $50,000   | $79,200  | $29,200 |

This is a treatment to choose, not one read on-chain: ask an adviser which
applies to you. Leave the price alone when Summ's tax settings treat collateral
as non-taxable: the deposit is then no disposal.

With summ-sync, set `collateralWithdrawalCostBase` instead
([its README](../packages/summ-sync/README.md)).

A loan ended by its TCY claim mostly needs none of this: its rows are in
`csv/upload/` and carry the deposits' value in USD
([specs/loans.md](specs/loans.md#loans-open-at-the-thorfi-collapse)). Summ
converts it at the claim day's rate, so for an account in another currency the
cost base moves with the exchange rate since the deposits. summ-sync's setting
takes that out; by hand, set the withdrawal's price as above, or leave it if
that move is small.

## Missing market prices

Every row whose asset Midgard prices carries Midgard's USD price (a frozen
pool's coin its dated market price, [prices.md](specs/prices.md)) as a reference
price, which Summ uses instead of its own market price (swaps: each
side's own price). That covers what Summ cannot price itself:

- **Tokens it doesn't know**, e.g. VTHOR received in a swap from RUNE: the
  swap's own price for each side. A token an aggregator delivered takes the
  value of what was sent.
- **Liquidity and savers positions.** The position token has no market price,
  so the **Receive LP Token** and **Return LP Token** rows carry the value of
  what went in or came out, per unit.

Rows already in Summ keep the price they were uploaded with. Summ sync sets the
reference price on those it manages, listed apart in its plan
([specs/summ-sync.md](specs/summ-sync.md#prices)).

Enter a value by hand only where a row has no reference price:

- **A position token left blank** (one holding an asset with no price or one
  whose pool was frozen with no market price found, an action that is not
  `success`, or a row of `all.csv` more than a day outside the run's periods)
  takes the value of what went in or came out at that time: add up the values
  of the action's **Add Liquidity** or **Remove Liquidity** rows. Find them in
  `all.csv` by the txid in their descriptions: it has both sides, also one in
  another wallet. For a TCY claim, take only the TCY row whose description names
  the same position token, as one claim can pay for several positions.
- **A Maya liquidity-auction position left blank** (its **Receive LP Token**
  row; a later return is valued as above) takes the value of the
  deposits that stayed in it, when they were sent, plus, with
  `mayaLiquidityAuction = "income"`, what the auction supplied
  ([specs/maya.md](specs/maya.md#liquidity-auction-2023)).
- **An unknown token outside a swap** takes the value of what it was exchanged
  for.

With `referencePrices = "swaps"` in the config only swaps (and liquid bonds of
bRUNE and TCY distributions) carry a reference price, as before October 2026,
so every position token needs its value by hand; the default, `"all"`, fills
them in ([specs/prices.md](specs/prices.md)).

Until late December 2026 each add or withdrawal also came with a `spam`
price-helper row ("Dummy transaction to get market price…"), to read a value
from. Those already in Summ count nothing and can stay.

The old CoinMarketCap price lookup and the `addReferencePrices`
wallet setting were removed; a config that still sets it gets a warning.
