# Liquidity

Midgard `addLiquidity` and `withdraw` actions, on THORChain and Maya. A
position is held as an LP token, so its cost base stays with the position
until it is withdrawn.

## Rows

| Action   | Rows                                                                                                                               |
| -------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| Add      | one `AddLiquidity` row per asset sent in (with its inbound fee, `fees.md`), and a `ReceiveLpToken` row for the position 10 s later |
| Withdraw | a `ReturnLpToken` row for the position, and one `RemoveLiquidity` row per asset paid out 20 s later, the native asset first        |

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

## Value of the position

Summ has no market price for an LP token. With `referencePrices = "all"`
(the default) the `ReceiveLpToken` and `ReturnLpToken` rows carry a reference
price: the USD value of what went in or came out at Midgard's pool prices (a
frozen pool's coin at its market price), per unit (`prices.md`, Position
tokens). Where a token row has none, the user values it by the action's
`AddLiquidity` or `RemoveLiquidity` rows, and a liquidity-auction position as
`prices.md` says (`../summ.md`, Missing market prices).

Until late December 2026 each add and withdrawal also had a `Spam`
price-helper row: the first asset's amount times the number of assets, for
Summ to price, so that the user could copy its value onto the token row. The
reference price replaced it. Helpers already in Summ count nothing;
summ-sync leaves them there (`summ-sync.md`, Plan).

## Golden cases

`liquidity/` and `maya/` in `test/cases`, from public transactions.
