# Bonds

What a THORChain node bond gives: the RUNE bonded and unbonded, and the
rewards it earns.

| Action | Rows                                                                                        | Fee                                                    |
| ------ | ------------------------------------------------------------------------------------------- | ------------------------------------------------------ |
| Bond   | `StakingDeposit`, the RUNE sent                                                             | 0.02 RUNE                                              |
| Unbond | `StakingWithdrawal`, the RUNE paid out                                                      | 0.02 RUNE                                              |
|        | with `accruedBondRewards = "income-on-unbond"`, a `Staking` row for the part that is reward | none, or 0.02 RUNE when the whole unbond is the reward |
|        | with `"income-at-each-churn"`, only the bond coming back; a `Fee` row when there is none    | 0.02 RUNE                                              |
| Churn  | with `"income-at-each-churn"`, a `Staking` row for the reward added to the bond             | none                                                   |
| Loss   | with `"income-at-each-churn"`, a `Lost` row for the RUNE taken from the bond                | none                                                   |

A bond is not treated as a sale of the RUNE: Summ's staking deposit and
withdrawal are not taxable, and the RUNE keeps its cost. Whether bonding is a
disposal is a tax question the exporter does not answer.

## Rewards

A churn is when THORChain rotates its nodes, every few days, by itself. At each
churn it adds the node's rewards, less its operator's fee, to every provider's
own bond. No transaction is sent to the provider, so Midgard
lists nothing. The added RUNE earns further rewards, can be slashed, and
can't be unbonded while the node is active or ready. It reaches the wallet
with an unbond, which can therefore pay out more than was ever bonded.

When these accrued rewards are income is a tax choice, set by the config key
`accruedBondRewards` ("accrued" only means added to the bond and not paid out
yet, not that they are income by then):

- `"income-on-unbond"`: when an unbond pays the reward to the wallet. The
  unbond's row is split: the bond coming back is a `StakingWithdrawal`, and what is
  above it a `Staking` row (income) at the same time, with RUNE's price.
- `"income-at-each-churn"`: when a churn adds the reward to the bond. Each
  reward is a `Staking` row at the churn, with RUNE's price then, and an unbond
  is only the bond coming back (Rewards at each churn, below).
- Not set: the unbond is one `StakingWithdrawal` of all of it, as before the
  key existed. That leaves the reward out of income, so the run ends with a
  warning that names each unbond that paid more than was bonded. An unbond
  whose bonded amount is not known (below) isn't named.

Like the run's other warnings, these cover the wallet's whole history, not only
the config's dates.

Setting `"income-on-unbond"` changes only the unbonds that paid a reward. The withdrawal row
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

With `"income-on-unbond"`, an unbond that pays less than was bonded (part of
it, or after slashing) has no reward. What was slashed stays in the amount
still bonded, so it is made up before anything later counts as reward. The loss
itself gets no row. Nor does the 1 RUNE THORChain takes from an operator's
first bond (THORNode `handler_bond.go`), so that reward is up to 1 RUNE low.

### Where what was bonded is not known

The unbond stays one `StakingWithdrawal`, and with the key set the run ends
with a warning that names it, when:

- no earlier bond of the wallet with that node is listed;
- a `REBOND` moved bond from or to the wallet on that node. Rebonds are not
  mapped yet: they are reported as unsupported. If Midgard lists one only for
  the other address, the run can't see it, and bond moved to a wallet that
  also bonded itself then counts as reward;
- the memo names another provider (`UNBOND:<node>:<amount>:<provider>`), or an
  earlier unbond on that node named this wallet;
- with `"income-at-each-churn"`, the bond changed earlier for a reason the run
  can't explain, or fell over churns it couldn't read by more than 1 part in
  1,000 (or 1 RUNE, when the wallet bonded with nothing there before), and the
  wallet hasn't unbonded all of it since (Rewards at each churn, below). The
  whole unbond is then the bond coming back, and may include rewards already
  exported as income.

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

### Rewards at each churn

With `accruedBondRewards = "income-at-each-churn"` the run reads the node's
bonds from THORNode (`/thorchain/node/<node>?height=`) in the block before each
churn and in the churn's block, from the wallet's first bond with it until the
wallet has nothing left there, and right after each of its unbonds
(`BondService`). Each read is stored, so later runs read only the new churns.
What the wallet's bond changed by between two reads, besides its own bonds and
unbonds, is one of these (`bondChanges`):

| Change      | When                                                                                             | Gives                                         |
| ----------- | ------------------------------------------------------------------------------------------------ | --------------------------------------------- |
| reward      | the bond rose in the churn's block                                                               | a `Staking` row at the churn                  |
| loss        | the bond fell a little, or every provider's bond fell by the same part                           | a `Lost` row, once losses add up to 0.01 RUNE |
| not read    | THORNode no longer serves the churns in between                                                  | listed under Enter by hand                    |
| unexplained | any other rise or fall, e.g. a `REBOND`, a `LEAVE` or the operator's unbond of the wallet's bond | listed under Enter by hand                    |

**An unbond** then only returns the bond: its `StakingWithdrawal` is at most
the RUNE still bonded, as above, and the rewards it also pays were income at
their churns, so they are not counted again. The description says what it paid
in all. An unbond that pays only rewards is a `Fee` row for its 0.02 RUNE. One
that leaves nothing with the node returns the whole bond, even when it paid
less: the difference is in the `Lost` rows. A fall over churns that couldn't be
read has no `Lost` row, only an entry under Enter by hand. If it was too large
for fees, such an unbond returns only what it paid (above): when you enter that
fall as a loss, also set this withdrawal, the one that leaves nothing, to all
the RUNE bonded less what earlier unbonds returned, or the loss counts twice.

**A loss** is slashing, or the node's own costs: THORChain takes the network
fee of each message a node sends (0.02 RUNE) from its bond, shared by all its
providers. The run can't tell them apart. Most are far below 0.01 RUNE, so
they are added up until they reach that, or until an unbond leaves nothing.
The 1 RUNE taken from an operator's first bond is counted here too. A fall
counts as a loss when it is up to 1 part in 1,000 of the wallet's bond, or
when another provider lost the same part of theirs. When there is no other
provider or no earlier read to compare with, or an unbond emptied the bond, up
to 1 part in 10 does.

- The row is dated at the read that found it, up to a churn after the loss, or
  at the unbond that emptied the bond. If a large one falls in the days around
  the end of a tax year, look up its date and correct the row by hand.
- A `Lost` row comes out of the RUNE the wallet holds outside its bonds as far
  as the rows go, so a wallet that bonded nearly everything can show a small
  balance below zero.
- Whether the loss can be claimed, and when, is a tax question the exporter
  does not answer.
- THORChain has refunded some slashes later, paid to the wallet with no
  transaction. The run has no row for a refund; only the balance check shows
  it. Enter it by hand, together with the loss it reduces: treat them as one
  event, not as a loss and an income.

**A new read never changes an earlier row**, unless it is of an old block that
wasn't served before. Midgard's churn list can miss a churn; its reward is then
found, and dated, at the next read, if another provider's bond rose by the same
part or there is no other provider.

**Old blocks.** THORNode servers keep only recent blocks (about 50 days of them
at the end of 2026). Churns before the oldest one served can't be read, and the
run says how much the bond changed over them. A block counts as not served when
THORNode answers that it can't load its state, or Liquify's gateway answers 503
"No archive nodes configured for this chain"; neither is retried. Reads already in the store stay,
so run the exporter at least once a month while bonded. `--offline` and
`--replay` use only stored reads.

A gateway can answer from its cache with the bonds of another block. THORNode's
reply names its block (the `Grpc-Metadata-X-Cosmos-Block-Height` header). One
from another block is not stored, and the wallet is skipped
([run-summary.md](run-summary.md), Not fetched). Run it again later, without
`--refetch-all`: the reads made so far are kept. If the same server keeps doing
it, read from another one with `THORNODE_API_URL`
([nodejs-instructions.md](../nodejs-instructions.md)). A server that leaves out the
header can't be checked.

**In a bond while already income.** The rows give the wallet each reward at its
churn, but its bank balance doesn't have it yet. The balance check allows for
it ([run-summary.md](run-summary.md), Balance check).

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
- `bond/unbond-rewards-at-churn`: the same unbond, with `"income-at-each-churn"`
- `bond/churn-reward`: the reward one churn added to a provider's bond (made-up values)

`test/BondService.test.ts` covers the reads, losses and changes that are not explained.
