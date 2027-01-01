# Loans (THORChain lending)

## Summary

Loan opens and repayments are Midgard `swap` actions with `txType` `loanOpen`
or `loanRepayment`. The exporter normally skips actions that are not
`success`. Two exceptions apply:

- **Loan repayments** that are `pending`: Midgard keeps a repayment pending
  until the loan is closed, but the repayment itself happened.
- **Loan opens with an output** that are `pending`: an output means the loan
  was paid out. In practice these are loans that borrowed RUNE, which Midgard
  reports as pending although they were paid (see below).

Pending loan opens with no output are skipped.

A loan's collateral, payout, repayment and returned collateral are each one
coin; a tx with none, or with several, fails the action (`activity.md`, One
coin per tx).

## Why a pending loan open with an output counts as success

Midgard adds an output when it records the payout. For loans paid out on
another chain, that is also when the action becomes `success`, so no such loan
is pending with an output. RUNE payouts are recorded without a txid, and those
actions stay `pending` although the output (the payout) is there. The rule is
therefore "an output means it was paid", not "RUNE is special"; the evidence:

Checked on 2026-10-01 against 3,000 public loan opens from Midgard (via
Liquify), January to September 2024, while lending was operating normally:

| Status      | Borrowed         | Outbound txid    | Count   |
| ----------- | ---------------- | ---------------- | ------- |
| success     | non-RUNE asset   | yes              | 2,657   |
| **pending** | **RUNE**         | **no**           | **325** |
| success     | RUNE             | yes (15), no (1) | 16      |
| pending     | nothing recorded | no               | 2       |

- `pending` tracks **RUNE payouts**, not failed loans. RUNE is paid out natively
  on THORChain, and Midgard records that payout without a txid, so it never
  marks those loan opens complete. Loans of any other asset are never pending,
  so every pending loan open with an output borrowed RUNE.
- **The loans were paid.** THORNode has pruned these transactions (even the
  successful ones), so payouts were checked with Midgard's borrower records
  (`/v2/borrower/<address>`): all 26 pending RUNE loan opens whose borrower has
  only that one loan have debt issued against it. None have zero.
- **Statuses change after the fact.** At least one RUNE loan open was reported
  as `success` in September 2024 and has been `pending` in every snapshot since
  December 2024. Exports made at different times can disagree unless pending
  RUNE loan opens are included.

### Edge case: pending with no output

Of the 2 pending loan opens with no output recorded, the one that can be
checked (a single-loan borrower) also has debt issued, so Midgard sometimes
omits the payout entirely. These are still skipped: without an output there is
no amount to export, and a borrower's debt is a per-address total, which can't
be attributed to one loan when the borrower has several.

## Rows

| Action         | Rows                                                                                                              |
| -------------- | ----------------------------------------------------------------------------------------------------------------- |
| Loan open      | `CollateralDeposit` (collateral sent in, with the inbound fee) and `Loan` (amount borrowed, no fee)               |
| Loan repayment | `LoanRepayment` (amount sent in, with the inbound fee) and, when the loan closes, `CollateralWithdrawal` (no fee) |

Fees follow `fees.md`.

## The collateral paid back

The repayment memo (`loan-:<collateral asset>:<destination>:…`) names the
collateral asset and the address it is paid back to. A memo with no
destination fails the action with an error that says so.

The collateral paid back is every output to the memo's destination (in any
case) in the collateral asset, however many outputs the action has:

- **None**: the loan is not closed (`No closure`); only the `LoanRepayment`
  row.
- **One or more**: the loan is closed. A large outbound is split into several
  outputs, each with its own txid; they are one `CollateralWithdrawal` row,
  their total, whose description names each payout txid (`fees.md`).

Any other output (another address, or another asset) is not exported, and
raises a warning naming its amount, asset and address, so it can be entered by
hand. An output to the destination with several coins fails the action (One
coin per tx, above). A destination that is a THORName is not resolved, so no
output matches it: the collateral is not exported, and the warning says the
destination is a name (`activity.md`, The memo's destination).

Checked on 2026-11-02 against 150 public loan repayments from Midgard (via
Liquify), the latest listed: 89 with no output, 60 with one (the collateral),
and 1 with two, both ETH to the destination, together the collateral withdrawn
(`3DE14894…`, the golden case `loan/repay-eth-loan-with-usdc-closed-split-outbound`:
the borrower record shows 3,496.12 ETH collateral withdrawn; the two outputs
add up to the swap's 3,444.45 ETH out less the two outbound fees).

The `CollateralWithdrawal` has the coin's price of the day it came back
(`prices.md`), not its value when deposited. It is in the BTC or ETH wallet's
file, which is not uploaded when Summ imports that chain (`periods.md`, Files),
so a price on it would not reach Summ. Pricing it at its deposits' value is done in Summ: by hand
(`../summ.md`, Collateral of a repaid loan), or by summ-sync's
`collateralWithdrawalCostBase` (`summ-sync.md`, Prices).

## Loans open at the ThorFi collapse

Lending was suspended in January 2025. A loan still open then was never
repaid or closed on chain. Its owner could claim TCY for the collateral's
value less the debt, one TCY per dollar (`thorfi-collapse.md`, Loans). The
claim is exported as the end of the loan, at the claim tx:

| Seconds | Row                    | Amount                                          | Price per unit (USD)               | Wallet               |
| ------- | ---------------------- | ----------------------------------------------- | ---------------------------------- | -------------------- |
| +0      | `CollateralWithdrawal` | all the collateral sent                         | its value when deposited           | the claiming address |
| +10     | `LoanRepayment`        | the debt ÷ the claim price                      | the claim price                    | the claiming address |
| +20     | `BridgeTradeOut`       | the rest of the collateral, quote the TCY       | the claim price × TCY's pool price | the claiming address |
| +30     | `BridgeTradeIn`        | the TCY                                         | TCY's pool price                   | the THORChain wallet |
| +40     | `StakingDeposit`       | the TCY (a claim stakes it, as for every claim) | TCY's pool price                   | the THORChain wallet |

The claim price is what the claim counted the collateral at, per unit sent:
(the TCY amount + the debt in TOR) ÷ the collateral amount. THORChain counted
the collateral after the deposit's fees, so this is up to about 1% below its
fixed price.

The claim's own L1 tx moves only dust, so Summ's import of the collateral's
chain holds none of the first three rows: they are uploaded with the THORChain
rows (`periods.md`, Files). Together they leave the wallet's balance as it was.

In tax terms:

- **Disposal of the collateral.** The collateral was given up for two things:
  the TCY, and a debt no longer owed. The proceeds are the sum of the two: the
  TCY's market value and the debt. The two rows that give it up share it as the
  claim did, a dollar for each TOR and each TCY: the traded part is collateral ×
  TCY amount ÷ (TCY amount + debt), and the repayment is the remainder, so the
  two add up to the collateral exactly. The debt is paid at the claim price in
  full. A TCY was worth less than the dollar it stood for, so the traded part is
  priced at what the TCY was worth.
- **Cost base.** A `CollateralDeposit` takes the collateral out of the
  wallet at its value that day, so the withdrawal brings it back at that same
  value. Its rise while it was deposited is not in the
  cost base, since no row has taxed it: the gain or loss is what the claim gave
  for the collateral less that value. The withdrawal has one USD price at the
  claim's time, while the deposits were earlier: in another currency its cost
  base differs from the deposits' value by the exchange rate's move between
  the dates. summ-sync's `collateralWithdrawalCostBase` can take that move out
  (`summ-sync.md`, Prices).
- **Acquisition of the TCY**, at its market value at the claim.
- No income and no fee: the claim's own fee is its tx's (`thorfi-collapse.md`).

For example, with made-up round numbers:

- 1 BTC was deposited when it was worth $50,000, and the debt is 25,000 TOR
  ($25,000, half of that).
- The claim counts 1 BTC at a fixed price, here $100,000, and gives one TCY for each dollar of it
  above the debt: 100,000 - 25,000 = 75,000 TCY.
- TCY trades at $0.20 at the claim, not $1, so they are worth $15,000.

The rows, main columns only:

```csv
Type,Base Currency,Base Amount,Quote Currency,Quote Amount,Reference Price Per Unit,Reference Price Currency
collateral-withdrawal,BTC,1,,,50000,USD
loan-repayment,BTC,0.25,,,100000,USD
bridge-trade-out,BTC,0.75,TCY,75000,20000,USD
bridge-trade-in,TCY,75000,,,0.2,USD
staking-deposit,TCY,75000,,,0.2,USD
```

| Step                                                        | USD     |
| ----------------------------------------------------------- | ------- |
| Cost base: the collateral back, at its value when deposited | 50,000  |
| Proceeds: 0.25 BTC given up for the debt                    | 25,000  |
| Proceeds: 0.75 BTC given up for the TCY                     | 15,000  |
| Loss: proceeds less cost base                               | -10,000 |
| Cost base of the TCY                                        | 15,000  |

The debt takes 25,000 ÷ 100,000 = 0.25 BTC. The other 0.75 BTC, counted as
$75,000, gives TCY worth $15,000, so it is priced at $20,000 per BTC. Neither is
BTC's market price at the claim. By row, the repayment is a gain of $12,500 and
the trade a loss of $22,500: -$10,000 together.

The withdrawal is not priced at $100,000. That would put the $50,000 rise since
the deposit in the cost base, untaxed, and make the loss $60,000.

The gain or loss assumes that the wallet disposes of the BTC just withdrawn;
which lots are matched depends on the tax software's method. The golden case
`tcy/claim-loan` has the rows of a real public claim.

What is observed and what is assumed:

- Observed: the TCY and its price, the debt, and each deposit and its price.
- Assumed: that the collateral settled the debt, that it did so at the claim
  (no chain event closed the loan), and the split between the two rows, which
  changes neither the total proceeds nor the total given up.

This is a treatment, not tax advice: whether a debt that is no longer owed is
proceeds, and whether the freeze or the claim is the event, are questions for
an adviser. A loan that was repaid is not affected: its rows are those above.

**The debt** is what Midgard's borrower record shows as issued less repaid for
the collateral asset, in TOR (one TOR is one US dollar). The borrowed asset
does not matter: THORChain kept the debt in TOR. If no more was issued
than repaid, there is no debt: no `LoanRepayment` row, and the whole collateral
is given up for the TCY (rare: a public ETH loan repaid slightly more than was
issued).

**The collateral** is what the wallet sent, as on the `CollateralDeposit` rows,
not Midgard's collateral figure, which is after the swap's and an affiliate's
fees. A borrower has one loan per collateral asset, and an open adds to it, so
the loan's deposits are the opens since the last repayment that paid
collateral back. An open counts when its rows are exported (`success`, or
`pending` with an output). Together they have to cover the collateral still
deposited (deposited less withdrawn).

Checked on 2026-12-26 against 129 public addresses with an open loan (Midgard,
via Liquify): the opens since the last repayment that paid collateral back cover
the collateral in all 129, by at most 1.1% more, usually about 0.05%. All of
them still had a debt. Over every address of the claim list with a BTC or ETH
loan still open, 1,688, they cover it in all but one, whose only open is
`pending` with no output.

**When something is missing**, the claim is a `Receive` and a
`StakingDeposit`, with a warning naming what is missing, and the loan stays
open in the export:

- the opens or the debt are not in the bundle (a replay of a run made before
  they were fetched), or the opens do not cover the collateral;
- the price of TCY or of a deposit is missing, as it always is with
  `referencePrices = "swaps"`, and for a claim outside the run's periods, whose
  rows are in `all.csv` only (`prices.md`): neither the value of the trade nor
  that of the withdrawal is known without them;
- the address also had a savers position in the asset: one claim for both
  (`thorfi-collapse.md`).

An answer from Midgard that cannot be right (the loan the claim was for is
missing or closed, or no open of it is listed at all) is an error instead, and
is not stored: the wallet is listed under Not fetched (`run-summary.md`), and
the next run asks again.
