# Liquidity

Midgard `addLiquidity` and `withdraw` actions, on THORChain and Maya. A
position is held as an LP token, so its cost base stays with the position
until it is withdrawn.

## Rows

| Action   | Rows                                                                                                                                                                     |
| -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Add      | one `AddLiquidity` row per asset sent in (with its inbound fee, `fees.md`), a `ReceiveLpToken` row for the position 10 s later, and a `Spam` price-helper row 20 s later |
| Withdraw | a `ReturnLpToken` row for the position, the `Spam` price-helper row, and one `RemoveLiquidity` row per asset paid out, the native asset first                            |

- The LP token is `ThorLP.<chain>.<asset>` of the pool, e.g. `ThorLP.BTC.BTC`
  (`MayaLP.…` on Maya), with the asset named as in `assets.md`.
- Its amount is the `liquidityUnits` Midgard reports for the action.
- The request that triggers a withdrawal, usually dust, is not exported; its
  gas is the fee on the `ReturnLpToken` row (`fees.md`).
- A withdrawal output with more than one coin fails the action (`activity.md`,
  One coin per tx).
- Descriptions say whether the add or withdrawal is symmetric (two assets),
  asymmetric (one) or savers.

Savers use the same rows with their own position token (`savers.md`); Maya's
liquidity auction adds rows of its own (`maya.md`). A one-sided add left
pending and then withdrawn made no position: it is exported as a refund
(`fees.md`, Pending adds that are withdrawn).

## Price helper

Summ has no market price for an LP token. With `referencePrices = "all"`
(the default) the `ReceiveLpToken` and `ReturnLpToken` rows carry a reference
price: the USD value of what went in or came out at Midgard's pool prices (a
frozen pool's coin at its market price), per unit (`prices.md`).

The `Spam` row holds the value of the same assets in an asset Summ does price:
the first asset's amount times the number of assets (twice the first asset
for a symmetric add, a copy of the one asset for an asymmetric add),
computed exactly and written like every other amount: `0.0000001`, never
`1e-7` or `0.30000000000000004`. Summ prices it and ignores it. It has no
reference price, so Summ's own value can be compared with the token's; where
a token row has none (`prices.md`, or with `referencePrices = "swaps"`), the
user copies the helper's fiat value onto it by hand (`../summ.md`).

The liquidity-auction position's helper is the deposited asset's side, twice
(`maya.md`), at the auction's end. That is not what the position cost, so its
value is never copied: a blank auction position is valued by its deposits
(`prices.md`, Position tokens).

## Golden cases

`liquidity/` and `maya/` in `test/cases`, from public transactions.
