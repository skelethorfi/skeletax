# Activity

A run turns source data into tax rows in stages:

```
sources ──► raw bundles ──► interpret ──► Activity ──► export ──► files
```

An **activity** records what happened on-chain in one action. "Action"
always means the raw source item (a Midgard action, or one contract event);
"activity" means the interpreted one. An activity can span several on-chain
transactions: a swap's inbound and outbound, a refund's send and return.

An activity says nothing about a tax tool: no Summ types, no row IDs, no
descriptions, and no choice of which file a row goes in. An interpreter makes it from a raw bundle (one
Midgard action with its THORNode and Cosmos txs). An exporter turns it into
rows, applying the tax treatment chosen in the config.

Kept apart this way, each kind of change touches one module:

- a new action type is a new interpreter;
- a change of treatment (e.g. secured assets as bridges) is a
  change in the exporter;
- a second output format is a second exporter.

The types are in `src/domain/` (`Activity.ts`, `Asset.ts`, `Amount.ts`,
`Issue.ts`).

## Shape

| Field      | Meaning                                                                                                                                                                                                                     |
| ---------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `id`       | The bundle's store record key, e.g. `midgard/bond.<txid>` or `maya-midgard/swap.<txid>` (`getBundleKey`); a FIN swap's without its fill hash (`rujira.md`, FIN fills). An action listed for several wallets is one activity |
| `protocol` | `thorchain` or `maya`                                                                                                                                                                                                       |
| `kind`     | What happened (see Kinds)                                                                                                                                                                                                   |
| `status`   | `success`, `pending` or `failed`, as the source reports it. The exporter decides what a pending or failed action gives                                                                                                      |
| `time`     | When the action happened (Midgard's date)                                                                                                                                                                                   |
| `memo`     | The memo the wallet sent, when there is one                                                                                                                                                                                 |
| `legs`     | Every amount that moved into or out of a wallet (see Legs)                                                                                                                                                                  |
| `prices`   | USD prices the source observed at the time, with where each came from (e.g. `midgard:swap.inPriceUSD`, `midgard:history.depths`; `prices.md`)                                                                               |
| `details`  | Strings a kind needs in order to be described, e.g. a bond's `node`, what was still `bonded` before an unbond, or that it `emptied` the bond (`bond.md`)                                                                    |

### Legs

A leg is one amount moving into or out of one wallet:

| Field       | Meaning                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| ----------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `direction` | `out` of or `in` to the wallet, from the wallet's side (as Summ sees it; `fees.md` explains THORChain's opposite words)                                                                                                                                                                                                                                                                                                                                                                |
| `wallet`    | The wallet's address                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `asset`     | See Assets                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `amount`    | Base units and decimals (see Amounts)                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `role`      | `principal`: what the action is about. `gas`: what the wallet paid to send its transaction (the inbound fee, `fees.md`). `returned`: paid back by the protocol (e.g. a refund). `reward`: income paid to the wallet                                                                                                                                                                                                                                                                    |
| `basis`     | `observed`: a source states this amount. `default`: assumed, e.g. THORChain's 0.02 RUNE native fee when nothing gives the gas                                                                                                                                                                                                                                                                                                                                                          |
| `txid`      | The on-chain tx the amount moved in, when the source gives it: the tx the wallet sent for an `out` leg, the protocol's payout for an `in` leg. None when the source gives an empty txid, or Midgard's all-zero one for a payout on the protocol's own chain (no tx of its own). A `gas` leg carries the txid of the tx it paid for and follows its leg, so each deposit keeps its own fee. An action's txids are its legs' txids; a payout to someone else (an affiliate) is not a leg |

Every amount is either observed or assumed, and `basis` says which. A
default is recorded as one, so a report can list the rows that rest on
assumptions.

Legs follow the fee rule in `fees.md`. The protocol's own fees (liquidity,
affiliate, outbound) are not legs: they are already deducted from what comes
out.

### Assets

An asset keeps the source's notation (`BTC.BTC`, `BTC/BTC`, `BTC~BTC`,
`BTC-BTC`, `THOR.RUNE`, `x/ruji`) and its kind:

| Kind                        | Examples                                                                                                                                                                                                    |
| --------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `native`                    | a chain's own coin or a protocol's token: `BTC.BTC`, `THOR.RUNE`, `THOR.TCY`, `MAYA.CACAO`, `x/ruji`                                                                                                        |
| `token`                     | a token on an L1 chain: `ETH.USDC-0X…`                                                                                                                                                                      |
| `synth`, `trade`, `secured` | held on THORChain or Maya, for an L1 asset: `BTC/BTC`, `BTC~BTC`, `BTC-BTC`                                                                                                                                 |
| `position`                  | a share of a pool; the notation is the pool, and `position` says which: `lp` (`BTC.BTC`), `savers` (`BTC/BTC`), `runepool` (`THOR.RUNE`) or `merge` (the asset a Rujira merge pool takes, e.g. `THOR.KUJI`) |

Naming an asset for a tax tool (`ThorSynth.BTC.BTC`, `ThorLP.BTC.BTC`,
`ThorSavers.BTC.BTC`, the `[assets]` prefixes) is the exporter's job
(`assets.md`, `savers.md`). Because a position is an asset, whether a deposit
into one is a disposal or a move into staking is the exporter's decision.

### Amounts

An amount is `{base: bigint, decimals}`, e.g. `{base: 2000000n, decimals: 8}`
is 0.02. It stays exact until a row is written. `formatAmount` gives the same
string the CSV has always had (`0.02`, `1`, `5000`).

The decimals are the protocol's, not the asset's own chain's: THORChain
holds every asset at 8 decimals, and Maya at 8 except CACAO (10) and MAYA
(4) (`maya.md`). So an L1 amount that Midgard reports is THORChain's 8-decimal
value, not the chain's exact one. An ETH or ERC-20 amount (18 or 6 decimals
on Ethereum) is cut to 8, and an inbound's gas is THORChain's observation of
it at 8 decimals, which can be one unit above the exact fee. A wallet import of the same L1 tx (Summ's own)
can differ from the CSV in the last decimals; Summ sync treats a difference of
at most one unit at the 8th decimal as equal (`summ-sync.md`). The exact value
is only on the L1 chain; the exporter does not read it.

## Kinds

`ActivityKind` is a closed union, so an exporter cannot be built until it
handles every kind.

| Kind                                            | Legs                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                | Details                                                                                                                                    |
| ----------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| `bond`                                          | out: principal RUNE (observed); out: gas 0.02 RUNE (default)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | `node`                                                                                                                                     |
| `unbond`                                        | in: principal RUNE (observed); out: gas 0.02 RUNE (default)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         | `node`                                                                                                                                     |
| `bond.reward`, `bond.loss`                      | in: reward, the RUNE a churn added to the wallet's node bond (observed: the bond in the churn's block less the block before); or out: principal, the RUNE slashing or the node's fees took from it. No gas (`bond.md`, Rewards at each churn)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `swap`                                          | out: principal, the full amount sent (observed, or default when grossed up for an affiliate cut Midgard took out, `fees.md`, Affiliate cut taken from a deposit. Observed: a partly filled streaming swap's deposit once its unfilled part is returned, `fees.md`, Partially filled swaps); in: returned, the unfilled part of a streaming swap paid back to the sender, or to the memo's refund address (observed, when any; The memo's destination, below); in: principal, paid to the memo's destination (observed); out: gas, the inbound fee (`fees.md`: observed from THORNode, else the native fee as a default, else none). Affiliate outputs are not legs. Prices: Midgard's `inPriceUSD` and `outPriceUSD`. Paid through an aggregator, the in leg is the token delivered (Aggregator payouts, below). A synth swapped from an L1 address (a savers withdrawal's internal leg) gives no activity, only an `ignored` issue | —                                                                                                                                          |
| `refund`                                        | out: principal, the amount sent (observed; THORNode's inbound coin when Midgard lists it after an affiliate cut, `fees.md`); in: returned, what the protocol paid back, in the wallet it was paid to (observed, when any; The memo's destination, below); out: gas, the inbound fee. The exporter writes the send as a failed-out with the fee, and sent − returned as a separate fee row (`fees.md`). A refund of an affiliate's cut, or of a partially filled swap's unfilled part, gives no activity, only an `ignored` issue                                                                                                                                                                                                                                                                                                                                                                                                    | `reason`                                                                                                                                   |
| `lp.add`, `savers.add`                          | out: principal per deposit (observed, or default when grossed up for an affiliate cut, `fees.md`; a savers deposit sent from an L1 wallet is the L1 asset, `savers.md`), each followed by its gas leg; in: principal, the position units to the first depositor's wallet (observed). Two deposits: the native asset first                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           | `pool`                                                                                                                                     |
| `lp.withdraw`, `savers.withdraw`                | in: principal per asset paid out (observed); out: principal, the position units given up (observed), followed by the request's gas leg (the request's own coin, usually dust, is not a leg)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         | `pool`                                                                                                                                     |
| `switch`                                        | out: principal, the asset on its old chain (observed), followed by its gas leg; in: principal, the same asset on THORChain (observed)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               | —                                                                                                                                          |
| `trade.deposit`, `trade.withdraw`               | out: principal, the coin sent to or from the trade account (observed), followed by its gas leg (a deposit's L1 gas; a withdrawal's native fee); in: principal, the trade asset credited, or the L1 coin paid out less the outbound fee (observed; `trade.md`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       | —                                                                                                                                          |
| `runepool.deposit`, `runepool.withdraw`         | the RUNE sent or received (observed; a withdrawal receives its coin less `affiliateAmount`, `fees.md`); the RUNEPool units received or given up, a `runepool` position (observed); gas: the native fee (default)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    | —                                                                                                                                          |
| `loan.open`                                     | out: principal, the collateral sent (observed; when Midgard shows `THOR.TOR`, the THORNode tx's coin), followed by its gas leg; in: principal, the amount borrowed, paid to the memo's destination (observed). `loans.md` says which pending loan opens count                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       | —                                                                                                                                          |
| `loan.repay`                                    | out: principal, the repayment (observed), followed by its gas leg; in: principal, the collateral paid back when the loan closes: each output to the memo's destination in the memo's collateral asset (observed; `loans.md`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | `collateral`: the memo's collateral asset                                                                                                  |
| `send`                                          | from the side of the wallet that listed it (`sends.md`): the sender's out: principal, the coin sent (observed), and out: gas, 0.02 RUNE (default); or the receiver's in: principal (observed). Midgard sends, and Viewblock sends from before 2022-04 that Midgard does not list                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    | `from`, `to`; `purpose: delegate-arkeo` for an Arkeo delegation; `failedAction` for a send to itself with an action memo, e.g. `TCY claim` |
| `tcy.claim`                                     | in: principal, the TCY claimed (observed); for a savers position, out: principal, the position's units given up (observed: Midgard's savers units of the claiming address; `thorfi-collapse.md`); gas: the native fee (default), only when the claim was sent from the same THORChain wallet                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | `claimedFor`: the address that held the claim; `claimFor: savers` and `asset` for a savers claim                                           |
| `tcy.stake`, `tcy.unstake`                      | the TCY sent or received (observed); gas: the native fee (default)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  | —                                                                                                                                          |
| `tcy.distribution`                              | in: reward, the RUNE paid to the wallet it was listed for (observed). Price: the RUNE price the TCY API gives (`midgard:tcy.distribution.price`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    | —                                                                                                                                          |
| `maya.distribution`                             | in: reward, the CACAO paid to a MAYA holder at a payout height (observed: Midgard's dividends list, the wallet's balance step, or the block's event; `maya.md`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     | `height`; `maya`: the MAYA held, when the balance step gives it                                                                            |
| `deposit.failed`                                | out: gas, the native fee (default); the coins the deposit asked for never moved (`failed.md`). A native deposit THORNode rejected (Midgard `failed`), from the block failed txs pay the fee, THORChain only                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         | `from`, `to`, `failedAction` (what the memo asked for, e.g. `swap`), `reason` (THORNode's error)                                           |
| `deposit.noop`                                  | out: gas, the native fee (default). A THORChain v1 deposit Midgard does not list that did nothing (`sends.md`, Txs Midgard omits)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   | `from`, `to`, `action` (what the memo asked for, e.g. `unbond`)                                                                            |
| `thorname`                                      | out: principal, the RUNE paid to register or renew (observed, when any; an update pays none); gas: the native fee (default). An update with no input address takes the name's owner as the wallet                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   | `name`                                                                                                                                     |
| `rujira.stake`                                  | out: principal, the coin bonded (observed); gas: the wasm call's gas from its Cosmos tx (observed, when any; not the native fee, `rujira.md`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       | `bond`: `liquid` or `account`; `shares` for a liquid bond                                                                                  |
| `rujira.fin.trade`                              | out: principal, the coin sent to FIN (observed); in: returned, any of it sent back (observed); in: principal, the coin received, net of FIN's fee, from the Cosmos tx (observed); gas as above                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      | —                                                                                                                                          |
| `rujira.merge.deposit`, `rujira.merge.withdraw` | the coin merged or the RUJI withdrawn (observed), against shares of the merge pool, a `merge` position (observed); gas as above                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     | —                                                                                                                                          |

Every Midgard action type the exporter maps has a kind. Maya actions go
through the same interpreters with Maya's protocol values (decimals, native
asset and fee, address prefix, chain); only a tx sent on THORChain inside a
Maya action pays THORChain's fee. Maya sends are not mapped yet.

## Example

A bond of 1 RUNE to a node, sent from `thor1-user-wallet-11111`
(`test/cases/bond/bond`):

```yaml
id: midgard/bond.0000…0000
protocol: thorchain
kind: bond
status: success
time: 2020-12-31T13:00:00.000Z
legs:
  - {
      direction: out,
      wallet: thor1-user-wallet-11111,
      asset: THOR.RUNE (native),
      amount: 1,
      role: principal,
      basis: observed,
      txid: 0000…0000,
    }
  - {
      direction: out,
      wallet: thor1-user-wallet-11111,
      asset: THOR.RUNE (native),
      amount: 0.02,
      role: gas,
      basis: default,
      txid: 0000…0000,
    }
prices: []
details: { node: thor1-node-address }
```

The Summ exporter (`src/export/summ/`) turns it into one `staking-deposit`
row of 1 RUNE with a 0.02 RUNE fee: today's row. The interpreter is
`src/interpret/midgard/bond.ts`.

## Not in an activity

- Summ types, the `+10 s` timestamps on receiving legs, and the `1/2 -`
  descriptions: these are Summ's format, so the
  Summ exporter adds them.
- Row IDs and file names: the exporter and the file layout produce them.
- The wallet being exported: an activity covers every wallet it touches. The
  exporter puts each leg's rows in its wallet's file.

## Tests

- `test/Domain.test.ts`: `formatAmount` matches the CSV's formatting for every
  decimals value in use, and `toAsset` kinds for each notation in
  `assets.md`.
- Every reviewed golden case is checked against its `activity.yaml`
  between `input.json` and `expected.yaml` (`fixtures.md`; none means no
  activities), so an interpreter bug and an exporter bug fail different
  checks.

## One coin per tx

A Midgard tx lists its `coins`, and a Cosmos `MsgSend` can carry several
denoms. Every interpreter maps one coin per tx it reads as a leg:

- a send: the coin sent;
- a swap: the coin sent, the output paid to the destination, and each return
  of the input asset; a stuck swap: the coin sent;
- a refund: the coin sent (the returned coins are summed);
- a liquidity or savers add: each deposit; a withdrawal: each output paid;
  Maya's liquidity auction: both sides and each RUNE deposit found;
- a loan: its collateral, payout, repayment and returned collateral;
- a switch: the coin sent and the coin minted;
- a bond or unbond, a change of a node bond at a churn, a RUNEPool deposit or withdrawal, a TCY claim, stake or
  unstake, and a THORName's payment;
- a trade account deposit or withdrawal (`trade.md`).

One of those txs with more than one coin fails the action (`expected 1 coin
but there were <n>`; a trade gives its own message, `trade.md`), rather than
export the first coin and drop the others without notice. A tx that must
carry a coin and has none fails too; a send, a THORName update and a
withdrawal request may carry none. Whether Midgard lists a tx with several
coins on mainnet is not confirmed.

A failed send moved no coin, so its coins are not read and it still gives its
fee row. A withdrawal's request coin is not a leg (`liquidity.md`), so its
coins are not checked.

- **Tests:** `test/MultiCoin.test.ts`.

## The memo's destination

A swap's or loan's legs paid "to the memo's destination" are the outputs to
the address in the memo's destination field (`=:ASSET:<destination>:…`,
`$+:ASSET:<destination>:…`, `$-:ASSET:<destination>:…`), in any case. The
field can also give a refund address, as `<destination>/<refund address>`
(`=:l:ltc1q…/0x77F8…:9256977/0/0:-_/t1:0/70`); only the part before the `/` is
the destination. A swap whose field is empty, or holds only `/<refund
address>`, is paid to the sender's own address (`swap.ts`).

The destination can be a THORName (on Maya, a MAYAName) instead of an address:
1 to 30 letters, digits, `-`, `_` or `+` (`=:BTC.BTC:myname`). The protocol pays
the address the name resolves to on the outbound chain, so no output carries the
name, and the exporter does not look names up. When no output is paid to a
swap's destination and the destination is a name, the destination is the one
address paid in an asset other than the input, leaving out affiliate outputs
(`affiliate: true`); returns are in the input asset, so they are not counted.
The swap's legs are then those of a swap to that address. If no address, or
more than one, is paid that way, the swap fails with `no matching out tx`,
saying the destination is a name. A loan's destination is not resolved: a loan
opened to a name fails the same way, and a repayment to a name exports no
collateral, with a warning that says so (`loans.md`).

The unfilled part of a partly filled swap can go to that refund address instead
of the sender. An output in the input asset to either address is the return,
and its `returned` leg is in the wallet it was paid to. The CSV nets the return
off the trade-out on the sender's wallet either way; no row moves the unfilled
part to a refund address, so such a swap carries a warning to record that
transfer by hand. A refund action's `returned` leg is likewise in the wallet
its outputs were paid to, with the sender's own spelling when that is the
sender, and the same warning when it is not; outputs to more than one address
leave the leg on the sender with a warning to check where they went
(`refund.ts`).

- **Tests:** `test/MemoDestination.test.ts` (including a partly filled swap
  and a refund returned to a refund address, and swaps and a loan to a THORName); the golden case
  `swap/bsc-usdt-to-ltc-refund-address`.

## Aggregator payouts

A swap's memo can end in an aggregator and a final token:
`=:ETH.ETH:<destination>:<limit>:<affiliate>:<fee>:<aggregator>:<final token>:<minimum>`.
The protocol swaps into the pool asset, and its outbound hands that to the
aggregator contract, which swaps it on a DEX and pays the destination. So the
pool asset never reaches the wallet, though Midgard reports it as the output.

- **Which swaps:** a swap whose memo has a final token and whose outbound is on
  an EVM chain (`isEvmChain`), on THORChain.
- **Source:** the outbound's receipt (`evm-payout/<chain>.<hash>`). The token is
  the `Transfer` log to the destination from a contract whose address ends in
  the memo's final token; several such transfers are summed. Symbol and decimals
  come from the token contract, read once and stored.
- **Activity:** the in leg is that token and amount (observed), keeping the
  outbound's txid. `details.paidVia` records the pool asset and amount.
- **No such transfer:** the leg stays the pool asset, the record stores
  `token: null`, and the action gets a warning. Usually the aggregator's swap
  failed and it paid the pool asset on, but a final token paid as a native coin
  leaves no log either, so it needs checking. A reverted outbound, or a receipt
  with no logs, stops the run and stores nothing.
- **Symbol:** read when the record is first fetched, in upper case as Midgard
  writes tokens, and kept. It is the contract's symbol then, not at the swap; a
  refetch (`--refetch-all`) after a rename changes the row's currency and ID. A
  symbol that would read as another currency (`UNI-V2`, `LUNA`) fails the action.
- **Loans** are not looked up: the loan mappers keep the pool asset.
- **Replaying a run from before this source:** no record, so the pool asset, as
  that run wrote it.

The aggregator's own fee and the DEX's price are inside the amount delivered, so
they are not legs. A token taxed on its way out of the wallet in the same tx is
recorded at the amount transferred to the wallet. Prices: `prices.md`.

**Not covered:**

- **Sent in through an aggregator** (`swapIn`): the wallet calls the aggregator,
  which swaps its token on a DEX and deposits the pool asset with the memo.
  THORChain records the wallet as sending the pool asset, so the out leg names
  that asset, though the wallet spent the token. Nothing in Midgard or THORNode
  shows the token; only the inbound's receipt does.
- **Maya**: aggregator swaps keep the pool asset, with no warning.
