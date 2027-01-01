# Test fixtures (golden cases)

## Summary

Every supported transaction type is covered by golden cases: real Midgard,
Viewblock or TCY distribution data, with the CSV rows the exporter must produce.
Cases must never contain a contributor's own wallets or transactions.

## Layout

```
test/cases/<group>/<name>/
  input.json      raw source data (a raw bundle)
  activity.yaml   reviewed activities (activity.md); none when the action gives none
  expected.yaml   reviewed CSV rows
```

`input.json`:

| Field               | Meaning                                                                                                                      |
| ------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| `description`       | What the case covers                                                                                                         |
| `source`            | `midgard`, `viewblock`, `tcy`, `maya-distribution` or `thornode-bond`                                                        |
| `wallet`            | The wallet being exported (every source but `midgard` is mapped for a wallet)                                                |
| `data`              | The Midgard action, Viewblock tx or TCY distribution item, as returned by the API; left out with `bondReads`                 |
| `protocol`          | Optional, `maya` for a Maya case (default `thorchain`)                                                                       |
| `thornodeTxs`       | Optional related THORNode `tx/status` responses (swaps and switches)                                                         |
| `cosmosTxs`         | Optional Cosmos txs of a contract action                                                                                     |
| `tokenPayout`       | Optional, what an aggregator outbound delivered (`activity.md`, Aggregator payouts)                                          |
| `depositSwap`       | Optional, a savers deposit's swap into the synth: what an L1 wallet sent (`savers.md`)                                       |
| `usdPrices`         | Optional USD prices at the action's time, by `THOR.RUNE`, `MAYA.CACAO` or pool (`prices.md`); the fixture tool fetches them  |
| `frozenPools`       | Optional: the pools in `usdPrices` whose price is their coin's dated market price, as the pool was frozen (`prices.md`)      |
| `inbounds`          | Optional: the THORChain sends attached to a Maya liquidity auction position, its deposits (`maya.md`)                        |
| `loanOpenUsdPrices` | Optional: the USD price of the collateral at each loan open behind a TCY claim, by the open's txid (`prices.md`)             |
| `inboundUsdPrices`  | Optional: the USD prices of each of `inbounds` at its own time, in the same order (`prices.md`)                              |
| `bonded`            | Optional: the RUNE the wallet still had bonded with the node before an unbond, in base units (`bond.md`)                     |
| `emptied`           | Optional: `true` when the unbond left nothing of the wallet's bond with the node (`bond.md`)                                 |
| `bondReads`         | Optional, a `thornode-bond` case's source instead of `data`: a node read around each churn, as the run stores it (`bond.md`) |
| `bondActions`       | With `bondReads`: the wallet's Midgard bonds and unbonds on that node                                                        |
| `bondUsdPrices`     | With `bondReads`: the USD prices of each change, by its height                                                               |
| `treatment`         | Optional config choices the case is mapped with, e.g. `{"referencePrices": "all"}`                                           |

`test/GoldenCases.test.ts` runs every case through `runBundle`, the same path the
exporter uses, and compares the result with `expected.yaml`. It also compares the activities
with `activity.yaml` (none means no activities), so an interpreter bug and an
exporter bug fail different checks. `npm run fixture -- show` prints both, and `--write` saves
both after review. A case without
`expected.yaml` is reported as a todo: its input is in, but its mapper or review is
not.

### End-to-end export

`test/OfflineExport.test.ts` runs the whole export on the cases, from the store
to the CSV files, with no network:

1. It builds a store (`snapshots.md`) from the reviewed THORChain cases
   (`test/helpers/caseStore.ts`). It writes a config with yearly files over
   the years of the cases' rows and a wallet for each case wallet and each
   wallet their rows name, then runs the exporter's sources and prices
   through a store whose fetches answer from the cases, so every record is
   stored under the key its service gives it. A record a case does not hold
   gets a stand-in that adds nothing to its rows: a THORNode status with
   nothing observed, a Viewblock lookup that found nothing, a Cosmos tx with
   no events, a claim list without the address, no price. An anonymised
   Viewblock send's placeholder hash (all zeros) is shared by every such case
   and by the anonymised Midgard cases' placeholder txids, so each gets a
   hash of its own, made from the case's name; its expected rows name that
   hash and take the row IDs it gives. A case is left out when it would
   clash with one already in the store: the same record of the same wallet
   (a case and its copy with prices: the one with prices is kept), another
   record under the same key with other data (anonymised Midgard cases'
   placeholder txids), or a Viewblock send whose hash a Midgard case also
   has, which the exporter drops as that action's inbound (`sends.md`). The
   test checks that Midgard, Viewblock and TCY cases are all in the store,
   and that no Viewblock case is left out. Maya cases are not in it, nor is a
   withdrawn pending add's case: it gives its add as found, and its anonymised
   add and withdrawal share a time, so the store's pairing could not find it.
2. It runs `src/full-export.ts --offline` on that config and checks that
   `all.csv` holds every case's `expected.yaml` rows and nothing else; that
   each row is in its period's `all-<period>` file and its wallet's file, and
   no other file is written; that `summary.md` reports the run with no
   warnings and no failed or unsupported actions; and that `snapshots.json`
   names every list and record in the store and nothing else (the store
   holds what the sources read, and the offline run reads it all).
3. It replays the run (`--replay`) and checks that it writes the same files.
4. It removes one record from a copy of the store and checks that an offline
   run fails, naming it.

## Required behaviour

### Source of a case

1. Prefer a public transaction from someone else with the same shape as the
   transaction being supported. The shape is the action type, its subtype
   (swap `txType` or contract `contractType`), status, input and output assets,
   contract funds denoms, whether the memo names an aggregator's final token,
   and whether the memo gives a refund address after its destination
   (`DESTADDR/REFUNDADDR`) and if so whether it is the sender's address or
   another one (a return to another address maps to that wallet).
2. Only if no such transaction exists, anonymise one with `npm run fixture --
anonymise`. It replaces every address, txid, signature and other base64
   blob, and every name in a memo (THORNames, affiliates, aggregator codes),
   with a placeholder; sets every date and time to one fixed value
   (2020-12-31 13:00 UTC, as in the hand-made cases) and every USD price to
   1; sets every block height to one height (below); blanks a refund's or
   failed deposit's `reason`, but keeps its start when that says the message
   ran (the SDK's `failed to execute message; message index: 0:`, the index
   always written as 0, or `out of gas`), which decides a failed deposit's
   fee; and replaces every
   number (including those in coin strings, memos and JSON inside strings) by
   its rank among the case's amounts (the smallest becomes 10, the next 20,
   …). An EVM receipt's fee (gas used × price, plus any L1 fee) is ranked
   as one amount and written back as 1 gas at that price. Each original value can identify a transaction on-chain on its own,
   but the mappers mostly depend on amounts only through equality and order,
   which ranks keep. Two rules do arithmetic on amounts, and their amounts are
   ranked again from the ranks they are made of. A deposit Midgard lists
   after an affiliate cut, when the original agrees with the cut, becomes the
   ranked deposit (THORNode's coin, else its own rank) less each affiliate's
   cut; a partly filled swap's coin swapped becomes its own rank less the cut,
   and its deposited coin the ranked THORNode coin (else its own rank) less
   the cut, as the mapper reads the one before and the other after the rest
   is returned; one that disagrees keeps its rank and its warning. A Maya liquidity
   auction's side becomes the ranked deposits found plus half a rank step
   when it was above them (less half when below), so it is then no other
   amount's rank. An affiliate's fee (a memo's fee field, Midgard's `affiliateFee`) is
   ranked among the case's fees in basis points (10, 20, …), not among the
   amounts. Every place a value appears moves with it. A case can still map
   to other rows or warnings once anonymised if a rule does other arithmetic,
   or a cut would cross another amount's rank (a case of some hundreds of
   amounts or more): `anonymise` says so on screen and in `TO-REVIEW.md`; fix it in
   `keepSums` in `Anonymise.ts` before committing.

   The height is 1000000, below every cutoff, unless the case's rows or
   issue kinds (row IDs and descriptions aside, which may hash or quote the
   height) differ there from those at its own height. Then it is the lowest
   of its protocol's cutoffs at or below the original that maps it the same:
   a failed THORChain tx's fee from `failedTxFeeFromHeight`, an affiliate cut
   taken from a deposit before `SWAP_CUT_BEFORE_HEIGHT`. So the height tells
   only what a rule of the case's mappers reads; the reviewer checks what
   that band still says about when the tx was. A case that maps to no rows
   yet (unsupported, or its mapper throws) can't show which rules read its
   height, so it gets the start of its band, which every listed rule reads
   as the original, and `anonymise` says so on screen and in `TO-REVIEW.md`:
   once the mapper exists, move the case's folder aside and anonymise the
   original again for the lowest height. When no candidate maps a case the
   same, a rule reads the height at a cutoff missing from `heightCutoffs`,
   and `anonymise` refuses. A new height rule adds its cutoff there, and an
   anonymised case of its action type whose original was above the cutoff is
   anonymised again, and its rows reviewed and saved again. Once a case maps,
   a test fails for an anonymised case not at the lowest height its mappers
   read the same.

   A TCY claim's data (`tcyClaim`) lists every claim-list entry, savers
   position, loan and synth of the claiming address; against the public claim
   list, that set of assets and the order of their amounts can find the
   address. Before ranking, it is trimmed to the entries of the amount the
   action paid and their savers position, loan or synth, with an open loan's debt,
   opens and the prices at them. The native fee goes
   to the entry whose asset sorts first, so when the paid entry isn't that one,
   placeholder entries (`A.ANON-1`, …, each with an amount of its own) that sort
   first take the other entries' place, and the claim keeps its rows.

   It then refuses to write the case if any token (4+ letters or digits) of
   the original survives that is not already in the public repo (`src/`,
   `docs/`, `test/`). That catches what the rules miss.

   It also writes `TO-REVIEW.md` next to the case, with a checklist. A fresh
   reviewer checks the case and deletes the file. Until then, the owner's
   pre-commit hook blocks committing anything in the case's folder, and CI
   fails if one is pushed. The review matters because the case's shape
   (action type, asset pair, contract type) remains.

### Bond reads

A `thornode-bond` case with `bondReads` holds what a run reads for a wallet's
bond on one node (`bond.md`, Rewards at each churn): the node's bonds by
provider one block before each churn and at it, and at each of the wallet's
unbonds, with the wallet's bonds and unbonds from Midgard. The case works out
the changes with `bondChanges`, as a run does, and maps every one, so it tests
how rewards and losses are found in real replies, not only how a change
becomes a row. Its rows are listed newest first, as in a run.

`npm run fixture -- bond <wallet> <node> <group/name>` fetches one, with the
same check against private data as `add`. THORNode serves only recent blocks
(about 50 days), so choose a wallet whose first bond on the node is recent: a
churn that is no longer served leaves a gap, and the tool warns. Such a case
is always someone else's public wallet and can't be anonymised: every
provider's bond at real heights would be left.

### Expected output

`expected.yaml` is written only after a person has checked the rows against the
spec for that transaction type. Saving the mapper's current output without
review would turn a bug into the expected result.

`expected.yaml` holds one YAML document per CSV row, separated by `---`, in
output order. A case that produces no rows contains only `[]`.

YAML is used so the rows are easy to review and can carry `#` comments
explaining why a value is what it is. Amounts and other number-like strings
must stay quoted (`"0.02"`), because the exporter outputs strings; `show --write`
quotes them automatically, and an unquoted number fails the test rather than
passing silently.

### Private data

Keep your own configs, caches and outputs in a folder outside the repo, and set
`TCT_PRIVATE_DIR` to it. The fixture tool then refuses to write a case
containing any address from that folder's `*.toml` configs, any 64-hex txid
found in it, or any entry in its `private-denylist.txt`. It prints only an
8-character prefix of each match.

Without `TCT_PRIVATE_DIR` there is nothing to check against, so the tool
warns, and `fetch` needs an explicit `--out` file.

### Search for a public tx

`similar` searches a wide range of blocks from random starts, a few pages
back from each, and lists at most one tx per start, five in all.

- **Range:** the blocks where a tx maps by the same rules as the given one:
  between the cutoffs around it in `heightCutoffs`, and on the same side of
  THORChain v1's last block, as another THORNode serves the txs before it. A
  contract action's range is the last 30 days instead, because it needs its
  Cosmos tx and the gateway's node keeps only recent ones.
- **Left out:** 30 days on each side of the given tx, or a sixth of the range
  when that is shorter.
- **Order:** txs with the same fields as the given one come first. For
  another, the fields only it has (`+`) or lacks (`-`) are listed: txs of one
  shape can still differ, e.g. a streamed swap's metadata, or an attribute
  that a later version of a contract adds. Check that the case still covers
  what it is for.
- A search that fails is reported, and the next start is tried. So is a page
  that takes over 15 s, as some of contract actions do. `--pages` sets how
  many pages are read in all (default 40). After 10 minutes no more are read.
  Running it again tries other starts.

It searches by block `height`, because `timestamp` queries time out on the
Liquify gateway.

## Workflow

```
npm run fixture -- fetch <txid>                       # saves to $TCT_PRIVATE_DIR/fixtures (or --out)
npm run fixture -- similar <private input.json>       # public txs of the same shape
npm run fixture -- add <public txid> <group/name>     # writes test/cases/<group/name>/input.json
npm run fixture -- bond <wallet> <node> <group/name>  # a public wallet's bond on a node, read at each churn
npm run fixture -- anonymise <input.json> <group/name>  # fallback
npm run fixture -- show test/cases/<group/name>       # print rows; add --write after review
```

Notes:

- Midgard contract actions carry their amounts in `metadata.contract.funds`, not in `coins`.
- `similar` skips a candidate that shares any private value: an input or output
  address or txid, or any field of its memo split on `:` and `/` (so a refund
  address, THORName or affiliate named only in the memo is checked too).
