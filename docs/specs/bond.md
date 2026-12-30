# Bonds

What a THORChain node bond gives: the RUNE bonded and unbonded, and the
rewards it earns.

| Action | Rows                                                                                        | Fee                                                    |
| ------ | ------------------------------------------------------------------------------------------- | ------------------------------------------------------ |
| Bond   | `StakingDeposit`, the RUNE sent                                                             | 0.02 RUNE                                              |
| Unbond | `StakingWithdrawal`, the RUNE paid out                                                      | 0.02 RUNE                                              |
|        | with `accruedBondRewards = "income-on-unbond"`, a `Staking` row for the part that is reward | none, or 0.02 RUNE when the whole unbond is the reward |

A bond is not treated as a sale of the RUNE: Summ's staking deposit and
withdrawal are not taxable, and the RUNE keeps its cost. Whether bonding is a
disposal is a tax question the exporter does not answer.

## Rewards

At each churn THORChain adds the node's rewards, less its operator's fee, to
every provider's own bond. No transaction is sent to the provider, so Midgard
lists nothing. The added RUNE earns further rewards, can be slashed, and
can't be unbonded while the node is active or ready. It reaches the wallet
with an unbond, which can therefore pay out more than was ever bonded.

When these accrued rewards are income is a tax choice, set by the config key
`accruedBondRewards` ("accrued" only means added to the bond and not paid out
yet, not that they are income by then):

- `"income-on-unbond"`: when an unbond pays the reward to the wallet. The
  unbond's row is split: the bond coming back is a `StakingWithdrawal`, and what is
  above it a `Staking` row (income) at the same time, with RUNE's price.
- Not set: the unbond is one `StakingWithdrawal` of all of it, as before the
  key existed. That leaves the reward out of income, so the run ends with a
  warning that names each unbond that paid more than was bonded. An unbond
  whose bonded amount is not known (below) isn't named.

Like the run's other warnings, these cover the wallet's whole history, not only
the config's dates.

Counting a reward when the churn adds it to the bond (`"income-on-churn"`) is
not supported yet: it needs the provider's bond before and after every churn,
each a THORNode read at a past height.

Setting the key changes only the unbonds that paid a reward. The withdrawal row
keeps its ID, with a smaller amount; the reward row is new. When the whole
unbond is reward, the reward row replaces the withdrawal row.

### How much of an unbond is reward

The run follows, per wallet and node, the RUNE still bonded: each bond adds to
it and each unbond takes from it (`attachBonded`). **The bond comes back
first**: an unbond is reward only for the part above what was still bonded.
With 1,000 RUNE bonded, an unbond of 600 has no reward, a second of 700 has
400 back and 300 reward, and any later one is all reward until RUNE is bonded
again.

THORChain doesn't say which RUNE an unbond takes, so this order is an
assumption. It only matters when a bond comes back in parts, and then for when
the reward is income, not for how much there is in the end.

An unbond that pays less than was bonded (part of it, or after slashing) has no
reward. What was slashed stays in the amount still bonded, so it is made up
before anything later counts as reward. The loss itself gets no row.

An operator's first bond has 1 RUNE taken from it by THORChain (THORNode
`handler_bond.go`), which the run doesn't see, so that reward is up to 1 RUNE
low.

### Where what was bonded is not known

The unbond stays one `StakingWithdrawal`, and with the key set the run ends
with a warning that names it, when:

- no earlier bond of the wallet with that node is listed;
- a `REBOND` moved bond from or to the wallet on that node. Rebonds are not
  mapped yet: they are reported as unsupported. If Midgard lists one only for
  the other address, the run can't see it, and bond moved to a wallet that
  also bonded itself then counts as reward;
- the memo names another provider (`UNBOND:<node>:<amount>:<provider>`), or an
  earlier unbond on that node named this wallet.

An unbond that names another provider is normally the operator's, of someone
else's bond (THORNode ignores the name when anyone else sends it). THORChain
pays that provider, but Midgard shows only the operator's address, so
the row is in the operator's wallet although the RUNE went elsewhere. If only
the provider's wallet is in the config, the run doesn't see the unbond at all,
and the provider's later unbonds count too little as reward. This is not handled
yet: check such an unbond by hand.

The run can't tell when only some of a wallet's bonds are listed: an unbond then
counts the missing bond as reward.

A `LEAVE` can also pay out the operator's bond (THORNode `handler_leave.go`).
Midgard doesn't list it as an unbond, so it is reported as unsupported: enter
the bond it paid back, and any reward above it, by hand.

### Rewards paid out at each churn

The operator's fee is paid to the operator's wallet at each churn (THORNode
`payNodeAccountBondAward`), with no transaction for Midgard to list. The run
has no row for it: an operator has to add that income by hand.

Since 2026 a provider can ask for a share of the rewards to be paid to a wallet
whenever they are distributed (`BONDYIELD:<node>:<basis points>`, THORNode
ADR-029). Such a payout is income when it is received, whatever
`accruedBondRewards` says. It is not supported yet, so add that income by hand:

- Paid in RUNE: it isn't sent by a transaction either, and Midgard doesn't list
  it. The run has no row for it; only the balance check shows the RUNE as a
  difference ([run-summary.md](run-summary.md), Balance check).
- Paid to a THORName with a preferred asset: THORChain collects the RUNE, swaps
  it and pays that asset to the name's address on its chain. The run has no row
  for that swap either.

## Golden cases

- `bond/bond`, `bond/unbond`: one row each
- `bond/unbond-rewards`: a bond and its rewards, with `accruedBondRewards = "income-on-unbond"`
